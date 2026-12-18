import type { Database } from "bun:sqlite";
import { VERSION } from "@oh-my-pi/pi-utils";
import { normalizeRequestIdentity, resolveRequestPricing } from "../pricing";
import {
	getJournaledGatewayPolicy,
	hostGatewayClients,
	journaledGatewayDirectives,
	journaledGatewayPolicyDue,
} from "./journaled";
import { nativeProvidersCompatible } from "./native-matching";
import {
	classifyGatewayRequest,
	type GatewayAccountingStatus,
	type GatewayRequestClass,
	gatewaySourceCost,
	isGatewayRequestInProgress,
	isPossiblyJournaledGatewayRequestClass,
	MESSAGE_INSERT,
	parseSourceCost,
	requestPricingValues,
	requestTokenLegs,
} from "./records";
import { normalizedSessionId } from "./schema";
import { createNativeZeroUsageReconciler } from "./zero-usage";

/**
 * Exactly-once precedence (the gateway view is never additive to message totals):
 * 1. Local transcripts own their requests, including fork-deduplicated entries.
 * 2. AgentsView's bifrost import and locally present omp UUIDs are excluded.
 * 3. Restore persisted native-journal owners, then match exact normalized tokens
 *    and at most 15 minutes within known scopes. Native judges require positive
 *    authoritative usage and one provider-compatible native candidate, never a
 *    requested/answered model comparison. Unscoped non-native requests require
 *    the model; nearest time then ID breaks their ties.
 * 4. Session-scoped zero native journals recover wire usage when outcomes agree.
 *    Unscoped mapped journaled clients match any native journal inside a tight
 *    window, preferring exact usage, then compatible outcome, then nearest time.
 *    Positive local usage/cost remains authoritative; zero journals recover wire usage.
 * 5. Journaled clients' unmatched potentially transcript-backed observations
 *    are excluded; definite native/nonchat requests still promote after grace.
 *    Later owners or journal-coverage changes remove promoted copies.
 * 6. Ownership is one-to-one: identical independent requests are never collapsed.
 * All deletes use ordinary SQL, preserving the existing dirty-hour triggers.
 */
export const MATCH_WINDOW_MS = 15 * 60_000;
export const DEFAULT_GRACE_MS = 30 * 60_000;
// Existing authoritative OMP native links have a 2502ms p99; round up to seconds.
export const DEFAULT_CLIENT_ZERO_PAIR_WINDOW_MS = 3_000;
/** Meta key with the configuration and next due time of the last recorded reconciliation. */
const RECONCILE_STATE_KEY = "external_reconcile_state";
/**
 * Bump whenever matching, ownership or promotion rules change, so the next
 * sync reconciles the stored rows again.
 */
const RECONCILE_VERSION = 1;

const TRANSPORT_MODEL_NAMESPACES: Readonly<Record<string, true>> = {
	openai: true,
	anthropic: true,
	factory: true,
	"factory-droid": true,
	drex: true,
	classifier: true,
	experientallabs: true,
	typesafe: true,
	gemini: true,
	"team-gateway": true,
	bifrost: true,
};

/** Display normalization is not ownership evidence: strip at most one known raw namespace. */
function matchesUnscopedModel(local: { model: string; raw_model: string | null }, gateway: GatewayRequest): boolean {
	const localModel = local.raw_model ?? local.model;
	const gatewayModel = gateway.raw_model ?? gateway.model;
	if (localModel === gatewayModel) return true;
	const slash = localModel.indexOf("/");
	return (
		slash > 0 &&
		TRANSPORT_MODEL_NAMESPACES[localModel.slice(0, slash).toLowerCase()] === true &&
		localModel.slice(slash + 1) === gatewayModel
	);
}

export interface ReconcileOptions {
	now?: number;
	graceMs?: number;
	journaledGatewayClients?: string;
	nativeZeroClientWindowMs?: number;
}

export interface ReconcileResult {
	linked: number;
	promoted: number;
	removed: number;
}

function reconcileConfiguration(options: ReconcileOptions): string {
	return JSON.stringify([
		RECONCILE_VERSION,
		VERSION,
		journaledGatewayDirectives(options.journaledGatewayClients),
		options.graceMs ?? DEFAULT_GRACE_MS,
		options.nativeZeroClientWindowMs ?? DEFAULT_CLIENT_ZERO_PAIR_WINDOW_MS,
	]);
}

/**
 * Earliest time at which reconciling unchanged rows can change them, or null.
 * Matching windows are relative to request timestamps; the clock only moves an
 * unmatched request past its grace window (it is promoted at `timestamp +
 * graceMs`) and the journaled-client windows ({@link journaledGatewayPolicyDue}).
 */
export function nextReconcileDue(database: Database, now: number, graceMs = DEFAULT_GRACE_MS): number | null {
	const waiting = database
		.query<{ timestamp: number | null }, []>(
			`SELECT MIN(timestamp) AS timestamp FROM gateway_requests WHERE linked_message_id IS NULL
			AND promoted_message_id IS NULL AND retry_message_id IS NULL AND accounting_status = 'pending'`,
		)
		.get()?.timestamp;
	const due = journaledGatewayPolicyDue(database, now);
	if (waiting === null || waiting === undefined) return due;
	return due === null ? waiting + graceMs : Math.min(due, waiting + graceMs);
}

/**
 * Whether reconciling at `now` can change rows unchanged since the last
 * {@link recordExternalReconcile}: nothing was recorded, the configuration
 * changed, the recorded due time arrived, or a request awaits reconciliation.
 * Otherwise reconciliation is a pure function of those rows, its configuration
 * and a clock that crossed no transition. Callers still run it after any row
 * write, and again after a run that wrote rows, until a run writes none.
 */
export function externalReconcileDue(database: Database, options: ReconcileOptions, now: number): boolean {
	const recorded = database
		.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
		.get(RECONCILE_STATE_KEY);
	if (!recorded) return true;
	const state = JSON.parse(recorded.value) as { configuration: string; due: number | null };
	if (state.configuration !== reconcileConfiguration(options) || (state.due !== null && now >= state.due)) return true;
	// Triggers flag unlinked requests near any changed message or scope; a full pass settles every flag.
	return Boolean(
		database
			.query(
				"SELECT 1 FROM gateway_requests WHERE linked_message_id IS NULL AND needs_reconcile = 1 AND retry_message_id IS NULL LIMIT 1",
			)
			.get(),
	);
}

/** Record a reconciliation that ran at `now`, for {@link externalReconcileDue}. */
export function recordExternalReconcile(database: Database, options: ReconcileOptions, now: number): void {
	const state = {
		configuration: reconcileConfiguration(options),
		due: nextReconcileDue(database, now, options.graceMs),
	};
	database
		.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
		.run(RECONCILE_STATE_KEY, JSON.stringify(state));
}

interface GatewayRequest {
	source_id: string;
	timestamp: number;
	object_type: string;
	request_class: GatewayRequestClass;
	provider: string | null;
	model: string | null;
	route: string;
	raw_provider: string | null;
	raw_model: string | null;
	cost_provenance: string | null;
	source_cost: string | null;
	virtual_key_name: string | null;
	app: string | null;
	user_agent: string | null;
	session_id: string | null;
	prompt_tokens: number | null;
	completion_tokens: number | null;
	total_tokens: number | null;
	cache_read_tokens: number | null;
	cache_write_tokens: number | null;
	cost: number | null;
	latency: number | null;
	status: string | null;
	stop_reason: string | null;
	accounting_status: GatewayAccountingStatus;
	needs_reconcile: number;
	linked_message_id: number | null;
	promoted_message_id: number | null;
	retry_message_id: number | null;
}

/** Normalize promoted outcomes without rewriting the raw gateway observation. */
function promotedStopReason(request: GatewayRequest): string {
	switch (request.status?.trim().toLowerCase()) {
		case "cancelled":
		case "canceled":
		case "aborted":
			return "aborted";
		case "error":
		case "failed":
		case "timeout":
		case "timed_out":
			return "error";
		default:
			return request.stop_reason ?? "stop";
	}
}

export function reconcileExternalSources(database: Database, options: ReconcileOptions = {}): ReconcileResult {
	const now = options.now ?? Date.now();
	const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
	return database.transaction(() => {
		const result: ReconcileResult = { linked: 0, promoted: 0, removed: 0 };
		const directChanges = database.query<{ count: number }, []>("SELECT changes() AS count");
		// Ownership is logical-session based, not a copied transcript's filesystem prefix.
		database
			.query(`DELETE FROM messages WHERE session_file IN (
				SELECT weaker.session_file FROM source_sessions weaker JOIN source_sessions stronger
					ON stronger.session_id = weaker.session_id
				WHERE (weaker.origin = 'agentsview' AND stronger.origin IN ('transcript', 'ledger'))
					OR (weaker.origin = 'ledger' AND stronger.origin = 'transcript'))`)
			.run();
		result.removed += directChanges.get()?.count ?? 0;
		// A physical result can be exported under more than one logical session.
		// Keep its strongest origin; retry ids are observations, never result keys.
		const duplicates = database
			.query<{ session_file: string; entry_id: string }, []>(`DELETE FROM messages WHERE id IN (
			SELECT id FROM (SELECT m.id, ROW_NUMBER() OVER (PARTITION BY m.gateway_request_id ORDER BY
				CASE s.origin WHEN 'transcript' THEN 0 WHEN 'ledger' THEN 1 WHEN 'agentsview' THEN 2 ELSE 3 END,
				m.id) AS ordinal FROM messages m LEFT JOIN source_sessions s ON s.session_file = m.session_file
				WHERE m.source <> 'gateway' AND m.gateway_request_id IS NOT NULL) WHERE ordinal > 1)
			OR (source = 'omp' AND session_file LIKE 'ledger:%' AND entry_id NOT LIKE 'line:%' AND EXISTS (
				SELECT 1 FROM messages owner WHERE owner.source = 'omp' AND owner.entry_id = messages.entry_id
					AND owner.timestamp = messages.timestamp AND owner.session_file <> messages.session_file
					AND (owner.session_file NOT LIKE 'ledger:%' OR owner.id < messages.id)))
			RETURNING session_file, entry_id`)
			.all();
		result.removed += duplicates.length;
		for (const duplicate of duplicates)
			database
				.query("DELETE FROM tool_calls WHERE session_file = ? AND entry_id = ?")
				.run(duplicate.session_file, duplicate.entry_id);
		database.run(`DELETE FROM tool_calls WHERE session_file LIKE 'ledger:%' AND entry_id NOT LIKE 'line:%' AND EXISTS (
			SELECT 1 FROM tool_calls owner WHERE owner.entry_id = tool_calls.entry_id AND owner.timestamp = tool_calls.timestamp
				AND owner.tool_call_id = tool_calls.tool_call_id AND owner.session_file <> tool_calls.session_file
				AND owner.session_file NOT LIKE 'agentsview:%'
				AND (owner.session_file NOT LIKE 'ledger:%' OR owner.id < tool_calls.id))`);
		database.run(`WITH counts AS (
			SELECT session_file, entry_id, COUNT(*) AS calls FROM tool_calls
			WHERE session_file LIKE 'ledger:%' GROUP BY session_file, entry_id)
			UPDATE tool_calls SET calls_in_turn = counts.calls FROM counts
			WHERE tool_calls.session_file = counts.session_file AND tool_calls.entry_id = counts.entry_id
				AND tool_calls.calls_in_turn <> counts.calls`);

		const zeroUsage = createNativeZeroUsageReconciler(database, {
			sessionWindowMs: MATCH_WINDOW_MS,
			clientWindowMs: options.nativeZeroClientWindowMs ?? DEFAULT_CLIENT_ZERO_PAIR_WINDOW_MS,
		});
		const restored = zeroUsage.restore();
		result.linked += restored.linked;
		result.removed += restored.removed;
		// A wire request id is stronger than all time/token/session heuristics,
		// including persisted links established before correlation was available.
		database.run(`UPDATE gateway_requests SET linked_message_id = NULL, needs_reconcile = 1
			WHERE linked_message_id IN (SELECT id FROM messages WHERE gateway_request_id IS NOT NULL)
				AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = gateway_requests.linked_message_id
					AND m.gateway_request_id = gateway_requests.source_id)`);
		const exact = database
			.query<{ source_id: string; id: number }, []>(
				`SELECT g.source_id, m.id FROM gateway_requests g JOIN messages m ON m.gateway_request_id = g.source_id
			LEFT JOIN source_sessions s ON s.session_file = m.session_file WHERE m.source <> 'gateway'
			ORDER BY CASE s.origin WHEN 'transcript' THEN 0 WHEN 'ledger' THEN 1 ELSE 2 END, m.id`,
			)
			.all();
		const exactRequests = new Set<string>();
		for (const owner of exact) {
			if (exactRequests.has(owner.source_id)) continue;
			exactRequests.add(owner.source_id);
			database
				.query(`UPDATE gateway_requests SET linked_message_id = NULL, needs_reconcile = 1
				WHERE linked_message_id = ? AND source_id <> ?`)
				.run(owner.id, owner.source_id);
			database
				.query(
					"UPDATE gateway_requests SET retry_message_id = NULL WHERE source_id = ? AND retry_message_id IS NOT NULL",
				)
				.run(owner.source_id);
			const linked = zeroUsage.exact(owner.source_id, owner.id);
			result.linked += linked.linked;
			result.removed += linked.removed;
		}
		database.run(`UPDATE gateway_requests SET retry_message_id = NULL, accounting_status = 'pending', needs_reconcile = 1
			WHERE retry_message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages m,
				json_each(COALESCE(m.gateway_request_ids, '[]')) attempt WHERE m.id = gateway_requests.retry_message_id
				AND attempt.value = gateway_requests.source_id AND m.gateway_request_id IS NOT attempt.value)`);
		const retryRows = database
			.query<{ source_id: string; id: number; promoted_message_id: number | null }, []>(
				`SELECT g.source_id, m.id, g.promoted_message_id FROM messages m,
			json_each(COALESCE(m.gateway_request_ids, '[]')) attempt JOIN gateway_requests g ON g.source_id = attempt.value
			LEFT JOIN source_sessions s ON s.session_file = m.session_file
			WHERE m.source <> 'gateway' AND attempt.value IS NOT m.gateway_request_id
				AND NOT EXISTS (SELECT 1 FROM messages primary_owner WHERE primary_owner.gateway_request_id = g.source_id)
			ORDER BY CASE s.origin WHEN 'transcript' THEN 0 WHEN 'ledger' THEN 1 ELSE 2 END, m.id`,
			)
			.all();
		const retried = new Set<string>();
		for (const attempt of retryRows) {
			if (retried.has(attempt.source_id)) continue;
			retried.add(attempt.source_id);
			if (attempt.promoted_message_id !== null) {
				database.query("DELETE FROM messages WHERE id = ? AND source = 'gateway'").run(attempt.promoted_message_id);
				result.removed += directChanges.get()?.count ?? 0;
			}
			database.query("DELETE FROM native_zero_usage_pairs WHERE gateway_source_id = ?").run(attempt.source_id);
			database
				.query(
					"UPDATE gateway_requests SET linked_message_id = NULL WHERE source_id = ? AND linked_message_id IS NOT NULL",
				)
				.run(attempt.source_id);
			database
				.query(`UPDATE gateway_requests SET retry_message_id = ?, promoted_message_id = NULL,
				accounting_status = 'retry', needs_reconcile = 0 WHERE source_id = ?
				AND (retry_message_id IS NOT ? OR promoted_message_id IS NOT NULL OR accounting_status <> 'retry' OR needs_reconcile <> 0)`)
				.run(attempt.id, attempt.source_id, attempt.id);
		}

		const base = `SELECT m.id, m.model, m.raw_model FROM messages m
			WHERE m.source <> 'gateway' AND m.tokens_known = 1 AND m.tokens_from_gateway = 0
			AND m.gateway_request_id IS NULL
			AND (m.gateway_request_ids IS NULL OR json_array_length(m.gateway_request_ids) = 0)
			AND m.output_tokens = ? AND m.input_tokens + m.cache_read_tokens + m.cache_write_tokens = ?
			AND m.timestamp BETWEEN ? AND ?
			AND NOT EXISTS (SELECT 1 FROM gateway_requests owned WHERE owned.linked_message_id = m.id)`;
		const scoped = database.query<{ id: number }, [number, number, number, number, string, number]>(`${base}
			AND EXISTS (SELECT 1 FROM source_session_scopes s WHERE s.session_file = m.session_file AND s.scope = ?)
			ORDER BY abs(m.timestamp - ?), CASE m.source WHEN 'omp' THEN 0 ELSE 1 END, m.id LIMIT 1`);
		const unscoped = database.query<
			{ id: number; model: string; raw_model: string | null },
			[number, number, number, number, number]
		>(`${base}
			ORDER BY abs(m.timestamp - ?), CASE m.source WHEN 'omp' THEN 0 ELSE 1 END, m.id`);
		const nativeCandidates = database.query<
			{ id: number; provider: string; raw_provider: string | null; api: string; claimed: number },
			[number, number, number, number, string, string]
		>(`SELECT m.id, m.provider, m.raw_provider, m.api,
			EXISTS (SELECT 1 FROM gateway_requests owned WHERE owned.linked_message_id = m.id) AS claimed
			FROM messages m WHERE m.source <> 'gateway' AND m.tokens_known = 1 AND m.tokens_from_gateway = 0
			AND m.gateway_request_id IS NULL
			AND (m.gateway_request_ids IS NULL OR json_array_length(m.gateway_request_ids) = 0)
			AND m.output_tokens = ? AND m.input_tokens + m.cache_read_tokens + m.cache_write_tokens = ?
			AND m.timestamp BETWEEN ? AND ?
			AND (? = '' OR EXISTS (SELECT 1 FROM source_session_scopes s
				WHERE s.session_file = m.session_file AND s.scope = ?))`);
		const link = database.query(
			"UPDATE gateway_requests SET linked_message_id = ?, promoted_message_id = NULL, accounting_status = 'linked', request_class = ?, needs_reconcile = 0 WHERE source_id = ?",
		);
		const remove = database.query<{ id: number }, [number]>(
			"DELETE FROM messages WHERE id = ? AND source = 'gateway' RETURNING id",
		);
		const promote = database.query(MESSAGE_INSERT);
		const promotedId = database.query<{ id: number }, [string, string]>(
			"SELECT id FROM messages WHERE session_file = ? AND entry_id = ?",
		);
		const setAccounting = database.query(
			"UPDATE gateway_requests SET promoted_message_id = ?, accounting_status = ?, needs_reconcile = 0 WHERE source_id = ?",
		);
		const setRequestClass = database.query("UPDATE gateway_requests SET request_class = ? WHERE source_id = ?");
		const forgetProcessing = database.query("DELETE FROM gateway_requests WHERE source_id = ?");
		const unknownOwner = database.query<
			{ model: string; raw_provider: string | null; raw_model: string | null },
			[number]
		>("SELECT model, raw_provider, raw_model FROM messages WHERE id = ? AND provider = 'unknown'");
		const setOwnerIdentity = database.query(`UPDATE messages SET provider = ?, route = ?
			WHERE id = ? AND (provider IS NOT ? OR route IS NOT ?)`);
		const enrichOwner = (id: number, request: GatewayRequest) => {
			const owner = unknownOwner.get(id);
			if (!owner) return;
			const wire = normalizeRequestIdentity({
				provider: request.provider ?? "unknown",
				model: request.model ?? "unknown",
				source: "gateway",
				route: request.cost_provenance === null ? undefined : request.route,
				rawProvider: request.raw_provider ?? undefined,
				rawModel: request.raw_model ?? undefined,
			});
			if (wire.provider === "unknown") return;
			const identity = normalizeRequestIdentity({
				provider: wire.provider,
				model: owner.model,
				route: wire.route,
				rawProvider: owner.raw_provider ?? undefined,
				rawModel: owner.raw_model ?? undefined,
			});
			setOwnerIdentity.run(identity.provider, identity.route, id, identity.provider, identity.route);
		};
		const nativeCandidate = (request: GatewayRequest, scope: string): { id: number } | null => {
			const prompt = request.prompt_tokens;
			const completion = request.completion_tokens;
			if (prompt === null || completion === null || prompt <= 0 || completion <= 0) return null;
			let unique: { id: number; claimed: number } | null = null;
			for (const possible of nativeCandidates.all(
				completion,
				prompt,
				request.timestamp - MATCH_WINDOW_MS,
				request.timestamp + MATCH_WINDOW_MS,
				scope,
				scope,
			)) {
				if (
					!nativeProvidersCompatible(
						possible.provider === "unknown" ? (possible.raw_provider ?? possible.provider) : possible.provider,
						possible.api,
						request.provider === "unknown" ? request.raw_provider : request.provider,
					)
				) {
					continue;
				}
				// Claimed rows still count toward ambiguity; ownership cannot change the link key.
				if (unique) return null;
				unique = possible;
			}
			return unique?.claimed === 0 ? unique : null;
		};
		const deferredNative: GatewayRequest[] = [];
		const requests = database
			.query<GatewayRequest, []>(
				"SELECT * FROM gateway_requests WHERE linked_message_id IS NULL AND retry_message_id IS NULL ORDER BY timestamp, source_id",
			)
			.iterate();
		for (const request of requests) {
			const requestClass = classifyGatewayRequest(request);
			if (request.needs_reconcile === 0 && request.promoted_message_id !== null) {
				if (request.request_class !== requestClass) setRequestClass.run(requestClass, request.source_id);
				continue;
			}
			if (isGatewayRequestInProgress(request.status)) {
				if (request.promoted_message_id !== null) result.removed += remove.get(request.promoted_message_id) ? 1 : 0;
				forgetProcessing.run(request.source_id);
				continue;
			}
			let candidate: { id: number } | null = null;
			if (requestClass === "native-judge") {
				const scope = normalizedSessionId(request.session_id?.trim() ?? "").trim();
				if (!scope && Object.values(hostGatewayClients()).includes(request.virtual_key_name ?? "")) {
					// Identity is resolved after the exact links below. A mapped journaled
					// client must never bypass its tight source/window gates via this path.
					deferredNative.push(request);
				} else {
					candidate = nativeCandidate(request, scope);
				}
			} else if (request.prompt_tokens !== null && request.completion_tokens !== null) {
				if (request.session_id) {
					candidate = scoped.get(
						request.completion_tokens,
						request.prompt_tokens,
						request.timestamp - MATCH_WINDOW_MS,
						request.timestamp + MATCH_WINDOW_MS,
						normalizedSessionId(request.session_id),
						request.timestamp,
					);
				} else if (request.model) {
					for (const possible of unscoped.all(
						request.completion_tokens,
						request.prompt_tokens,
						request.timestamp - MATCH_WINDOW_MS,
						request.timestamp + MATCH_WINDOW_MS,
						request.timestamp,
					)) {
						if (matchesUnscopedModel(possible, request)) {
							candidate = possible;
							break;
						}
					}
				}
			}
			if (candidate) {
				if (request.promoted_message_id !== null) result.removed += remove.get(request.promoted_message_id) ? 1 : 0;
				enrichOwner(candidate.id, request);
				link.run(candidate.id, requestClass, request.source_id);
				result.linked++;
				continue;
			}
			if (request.request_class !== requestClass) setRequestClass.run(requestClass, request.source_id);
		}

		// Resolve identity from authoritative links before mapped native matching.
		let policy = getJournaledGatewayPolicy(database, { now, config: options.journaledGatewayClients });
		let clientLinksChanged = false;
		const legacyClientLinks = database.query<{ source_id: string; session_id: string | null }, [string]>(
			`SELECT g.source_id, g.session_id FROM gateway_requests g
			WHERE g.virtual_key_name = ? AND g.request_class = 'native-judge' AND g.linked_message_id IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM native_zero_usage_pairs p WHERE p.gateway_source_id = g.source_id)
				AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = g.linked_message_id AND m.gateway_request_id = g.source_id)`,
		);
		const releaseLegacyClientLink = database.query(`UPDATE gateway_requests SET linked_message_id = NULL,
			accounting_status = CASE WHEN promoted_message_id IS NULL THEN 'pending' ELSE 'gateway' END,
			needs_reconcile = 1 WHERE source_id = ? AND linked_message_id IS NOT NULL`);
		for (const client of Object.values(hostGatewayClients())) {
			if (!policy.clients.has(client)) continue;
			for (const previous of legacyClientLinks.all(client)) {
				if (!normalizedSessionId(previous.session_id?.trim() ?? "").trim()) {
					// Old source-agnostic exact links must obey the same client/window
					// boundary as newly observed native requests.
					clientLinksChanged = releaseLegacyClientLink.run(previous.source_id).changes > 0 || clientLinksChanged;
				}
			}
		}
		for (const request of deferredNative) {
			if (policy.clients.has(request.virtual_key_name ?? "")) continue;
			const candidate = nativeCandidate(request, "");
			if (!candidate) continue;
			if (request.promoted_message_id !== null) result.removed += remove.get(request.promoted_message_id) ? 1 : 0;
			enrichOwner(candidate.id, request);
			link.run(candidate.id, "native-judge", request.source_id);
			result.linked++;
			clientLinksChanged = true;
		}
		const paired = zeroUsage.pair(policy.clients);
		result.linked += paired.linked;
		result.removed += paired.removed;
		if (clientLinksChanged || paired.linked > 0) {
			policy = getJournaledGatewayPolicy(database, { now, config: options.journaledGatewayClients });
		}
		const unmatched = database
			.query<GatewayRequest, []>(
				"SELECT * FROM gateway_requests WHERE linked_message_id IS NULL AND retry_message_id IS NULL ORDER BY timestamp, source_id",
			)
			.iterate();
		for (const request of unmatched) {
			const requestClass = request.request_class;
			if (
				request.virtual_key_name !== null &&
				policy.clients.has(request.virtual_key_name) &&
				isPossiblyJournaledGatewayRequestClass(requestClass)
			) {
				if (request.promoted_message_id !== null) result.removed += remove.get(request.promoted_message_id) ? 1 : 0;
				if (
					request.promoted_message_id !== null ||
					request.accounting_status !== "unjournaled" ||
					request.needs_reconcile !== 0
				) {
					setAccounting.run(null, "unjournaled", request.source_id);
				}
				continue;
			}
			if (request.timestamp > now - graceMs) {
				if (request.promoted_message_id !== null) result.removed += remove.get(request.promoted_message_id) ? 1 : 0;
				if (
					request.promoted_message_id !== null ||
					request.accounting_status !== "pending" ||
					request.needs_reconcile !== 0
				) {
					setAccounting.run(null, "pending", request.source_id);
				}
				continue;
			}
			if (
				request.promoted_message_id !== null &&
				request.needs_reconcile === 0 &&
				request.accounting_status === "gateway"
			) {
				continue;
			}
			const usage = requestTokenLegs({
				prompt: request.prompt_tokens,
				completion: request.completion_tokens,
				cacheRead: request.cache_read_tokens,
				cacheWrite: request.cache_write_tokens,
				total: request.total_tokens,
				objectType: request.object_type,
			});
			const sessionFile = `bifrost:${request.source_id}`;
			const existing = promotedId.get(sessionFile, request.source_id);
			const sourceCost = gatewaySourceCost(request);
			const known = usage.known;
			const pricing = resolveRequestPricing({
				provider: request.provider ?? "unknown",
				model: request.model ?? "unknown",
				source: "gateway",
				route: request.cost_provenance === null ? undefined : request.route,
				rawProvider: request.raw_provider ?? undefined,
				rawModel: request.raw_model ?? undefined,
				timestamp: request.timestamp,
				status: request.status,
				stopReason: request.stop_reason,
				tokensKnown: known,
				usage: { ...usage, cost: parseSourceCost(sourceCost) },
			});
			promote.run(
				sessionFile,
				request.source_id,
				request.virtual_key_name ?? "Gateway (unidentified client)",
				request.object_type,
				request.timestamp,
				request.latency,
				promotedStopReason(request),
				null,
				usage.input,
				usage.output,
				usage.cacheRead,
				usage.cacheWrite,
				usage.totalTokens,
				"main",
				"gateway",
				0,
				known ? 1 : 0,
				0,
				null,
				request.source_id,
				JSON.stringify([request.source_id]),
				...requestPricingValues(pricing, sourceCost),
			);
			const id = existing?.id ?? promotedId.get(sessionFile, request.source_id)?.id;
			if (id !== undefined) {
				setAccounting.run(id, "gateway", request.source_id);
				if (!existing) result.promoted++;
			}
		}
		return result;
	})();
}
