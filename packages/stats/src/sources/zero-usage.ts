import type { Database } from "bun:sqlite";
import type { Usage } from "@oh-my-pi/pi-ai";
import { normalizeRequestIdentity, resolveRequestPricing } from "../pricing";
import type { StatsSource } from "../shared-types";
import { hostGatewayClients } from "./journaled";
import { nativeProvidersCompatible } from "./native-matching";
import {
	classifyGatewayRequest,
	gatewaySourceCost,
	isGatewayRequestInProgress,
	parseSourceCost,
	REQUEST_PRICING_COLUMNS,
	requestPricingValues,
	requestTokenLegs,
	type RequestTokenLegs,
	serializeSourceCost,
} from "./records";
import { normalizedSessionId } from "./schema";

interface GatewayObservation {
	source_id: string;
	timestamp: number;
	object_type: string;
	provider: string | null;
	model: string | null;
	route: string;
	raw_provider: string | null;
	raw_model: string | null;
	cost_provenance: string | null;
	source_cost: string | null;
	app: string | null;
	user_agent: string | null;
	virtual_key_name: string | null;
	session_id: string | null;
	prompt_tokens: number | null;
	completion_tokens: number | null;
	total_tokens: number | null;
	cache_read_tokens: number | null;
	cache_write_tokens: number | null;
	cost: number | null;
	status: string | null;
	stop_reason: string | null;
	linked_message_id: number | null;
	promoted_message_id: number | null;
}

interface CanonicalJournal {
	id: number;
	entry_id: string;
	timestamp: number;
	session_file: string;
	source: StatsSource;
	provider: string;
	model: string;
	route: string;
	raw_provider: string | null;
	raw_model: string | null;
	cost_provenance: string | null;
	pricing_reason: string | null;
	source_cost: string | null;
	pricing_usage: string | null;
	api: string;
	stop_reason: string;
	is_model_usage: number;
	tokens_from_gateway: number;
	gateway_status: string | null;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	total_tokens: number;
	cost_input: number;
	cost_output: number;
	cost_cache_read: number;
	cost_cache_write: number;
	cost_total: number;
	cost_no_cache_input: number | null;
	cost_unpriced: number;
	tokens_known: number;
	estimated: number;
	session_agent: string | null;
	session_machine: string | null;
	session_host: string | null;
	session_origin: string | null;
	gateway_request_id: string | null;
	gateway_request_ids: string | null;
}

type ScopeKind = "session" | "client" | "request-id";

interface PairIdentity {
	gateway_source_id: string;
	entry_id: string;
	entry_timestamp: number;
	session_file: string;
	local_source: string;
	local_identity: string;
	scope_kind: ScopeKind;
	scope_value: string;
	usage_source: "gateway" | "local";
}

interface ZeroUsagePair extends PairIdentity {
	original_provider: string | null;
	original_model: string | null;
	original_route: string | null;
	original_raw_provider: string | null;
	original_raw_model: string | null;
	original_cost_provenance: string | null;
	original_pricing_reason: string | null;
	original_source_cost: string | null;
	original_pricing_usage: string | null;
	original_token_usage: string | null;
	original_cost_input: number;
	original_cost_output: number;
	original_cost_cache_read: number;
	original_cost_cache_write: number;
	original_cost_total: number;
	original_cost_no_cache_input: number | null;
	original_cost_unpriced: number;
	original_tokens_known: number;
	original_estimated: number;
}

interface PairingResult {
	linked: number;
	removed: number;
}

interface PairingEdge {
	request: GatewayObservation;
	journal: CanonicalJournal;
	scopeKind: ScopeKind;
	scopeValue: string;
	exactUsage: boolean;
	compatibleOutcome: boolean;
}

function isZeroUsage(journal: CanonicalJournal): boolean {
	return (
		journal.input_tokens === 0 &&
		journal.output_tokens === 0 &&
		journal.cache_read_tokens === 0 &&
		journal.cache_write_tokens === 0 &&
		journal.total_tokens === 0
	);
}

function sessionScope(request: GatewayObservation): string {
	return normalizedSessionId(request.session_id?.trim() ?? "").trim();
}

/** Only these client identities have an authoritative canonical-source mapping. */
function clientScope(journal: CanonicalJournal): string | null {
	if (journal.source === "omp")
		return (
			hostGatewayClients()[journal.session_host ?? "local"] ?? (journal.session_origin === "ledger" ? null : "OMP")
		);
	if (journal.source === "agentsview" && journal.session_agent === "omp") {
		const host = journal.session_machine?.toLowerCase() ?? journal.session_host;
		return host ? (hostGatewayClients()[host] ?? null) : null;
	}
	return null;
}

function gatewayOutcome(request: GatewayObservation): string | null {
	switch (request.status?.trim().toLowerCase()) {
		case "success":
			return "answered";
		case "error":
			return "error";
		case "cancelled":
		case "canceled":
		case "aborted":
			return "aborted";
		default:
			return null;
	}
}

function journalOutcome(journal: CanonicalJournal): string | null {
	switch (journal.stop_reason) {
		case "stop":
		case "answered":
			return "answered";
		case "error":
			return "error";
		case "aborted":
			return "aborted";
		default:
			return null;
	}
}

function nativeIdentityCompatible(
	request: GatewayObservation,
	journal: CanonicalJournal,
	pair?: ZeroUsagePair,
): boolean {
	if (journal.is_model_usage !== 1 || clientScope(journal) === null) return false;
	const gatewayProvider = request.provider === "unknown" ? request.raw_provider : request.provider;
	if (
		!nativeProvidersCompatible(
			journal.provider === "unknown" ? (journal.raw_provider ?? journal.provider) : journal.provider,
			journal.api,
			gatewayProvider,
		)
	) {
		return false;
	}
	// A heuristic pair's recovered serving identity cannot validate its own original upstream.
	const originalProvider = pair?.original_provider;
	return (
		!originalProvider ||
		nativeProvidersCompatible(
			originalProvider === "unknown" ? (pair?.original_raw_provider ?? originalProvider) : originalProvider,
			journal.api,
			gatewayProvider,
		)
	);
}

function outcomesCompatible(request: GatewayObservation, journal: CanonicalJournal): boolean {
	const outcome = gatewayOutcome(request);
	return outcome !== null && outcome === journalOutcome(journal);
}

function rememberOriginal(pair: PairIdentity, journal: CanonicalJournal): ZeroUsagePair {
	return {
		...pair,
		original_provider: journal.provider,
		original_model: journal.model,
		original_route: journal.route,
		original_raw_provider: journal.raw_provider,
		original_raw_model: journal.raw_model,
		original_cost_provenance: journal.cost_provenance,
		original_pricing_reason: journal.pricing_reason,
		original_source_cost: journal.source_cost,
		original_pricing_usage: journal.pricing_usage,
		original_token_usage: JSON.stringify({
			input: journal.input_tokens,
			output: journal.output_tokens,
			cacheRead: journal.cache_read_tokens,
			cacheWrite: journal.cache_write_tokens,
			totalTokens: journal.total_tokens,
		}),
		original_cost_input: journal.cost_input,
		original_cost_output: journal.cost_output,
		original_cost_cache_read: journal.cost_cache_read,
		original_cost_cache_write: journal.cost_cache_write,
		original_cost_total: journal.cost_total,
		original_cost_no_cache_input: journal.cost_no_cache_input,
		original_cost_unpriced: journal.cost_unpriced,
		original_tokens_known: journal.tokens_known,
		original_estimated: journal.estimated,
	};
}

function originalSourceCost(pair: ZeroUsagePair): string | null {
	return (
		pair.original_source_cost ??
		(pair.original_cost_provenance === null
			? serializeSourceCost({
					input: pair.original_cost_input,
					output: pair.original_cost_output,
					cacheRead: pair.original_cost_cache_read,
					cacheWrite: pair.original_cost_cache_write,
					total: pair.original_cost_total,
				})
			: null)
	);
}

function originalUsage(pair: ZeroUsagePair, journal: CanonicalJournal): (number | string | null)[] {
	const sourceCost = originalSourceCost(pair);
	const extras = pair.original_pricing_usage
		? (JSON.parse(pair.original_pricing_usage) as Pick<Usage, "orchestration" | "cttl">)
		: {};
	const usage = pair.original_token_usage
		? (JSON.parse(pair.original_token_usage) as Omit<Usage, "cost">)
		: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
	const pricing = resolveRequestPricing({
		provider: pair.original_provider ?? journal.raw_provider ?? journal.provider,
		model: pair.original_model ?? journal.model,
		route: pair.original_route ?? undefined,
		rawProvider: pair.original_raw_provider ?? journal.raw_provider ?? undefined,
		rawModel: pair.original_raw_model ?? journal.raw_model ?? undefined,
		source: journal.source,
		timestamp: journal.timestamp,
		stopReason: journal.stop_reason,
		tokensKnown: pair.original_tokens_known !== 0,
		usage: {
			...extras,
			...usage,
			cost: parseSourceCost(sourceCost),
		},
	});
	return [
		usage.input,
		usage.output,
		usage.cacheRead,
		usage.cacheWrite,
		usage.totalTokens,
		...requestPricingValues(pricing, sourceCost, pair.original_pricing_usage),
		pair.original_tokens_known,
		pair.original_estimated,
		0,
		null,
	];
}

function wireUsage(
	request: GatewayObservation,
	pair: ZeroUsagePair,
	journal: CanonicalJournal,
	usage: RequestTokenLegs,
): (number | string | null)[] {
	const { input, output, cacheRead, cacheWrite, totalTokens: total, known } = usage;
	const wireCost = gatewaySourceCost(request);
	const recordedWire = parseSourceCost(wireCost);
	const hasWireCharge = recordedWire !== undefined && Object.values(recordedWire).some(cost => cost !== 0);
	const localCost = originalSourceCost(pair);
	const recordedLocal = parseSourceCost(localCost);
	const hasLocalCharge = recordedLocal !== undefined && Object.values(recordedLocal).some(cost => cost !== 0);
	const sourceCost = !hasWireCharge && hasLocalCharge ? localCost : wireCost;
	const pricing = resolveRequestPricing({
		provider: journal.provider === "unknown" ? (request.provider ?? journal.provider) : journal.provider,
		model: journal.model,
		route: request.route,
		rawProvider: journal.raw_provider ?? undefined,
		rawModel: journal.raw_model ?? undefined,
		source: journal.source,
		timestamp: journal.timestamp,
		status: request.status,
		stopReason: journal.stop_reason,
		tokensKnown: known,
		usage: { input, output, cacheRead, cacheWrite, totalTokens: total, cost: parseSourceCost(sourceCost) },
	});
	return [
		input,
		output,
		cacheRead,
		cacheWrite,
		total,
		...requestPricingValues(pricing, sourceCost),
		known ? 1 : 0,
		0,
		1,
		request.status,
	];
}

const UNCLAIMED_NATIVE_JOURNALS_SQL = `m.is_model_usage = 1 AND m.tokens_from_gateway = 0
	AND m.gateway_request_id IS NULL
	AND (m.gateway_request_ids IS NULL OR json_array_length(m.gateway_request_ids) = 0)
	AND m.timestamp BETWEEN ? AND ?
	AND NOT EXISTS (SELECT 1 FROM gateway_requests g WHERE g.linked_message_id = m.id)
	AND NOT EXISTS (SELECT 1 FROM native_zero_usage_pairs p
		WHERE p.local_source = m.source AND p.entry_id = m.entry_id AND p.entry_timestamp = m.timestamp
			AND (p.local_source = 'omp' OR p.session_file = m.session_file))`;

/** Keep the production range queries inspectable without duplicating their access contract in tests. */
export const NATIVE_CLIENT_CANDIDATES_SQL = {
	omp: `SELECT m.*, s.agent AS session_agent, s.machine AS session_machine, s.host AS session_host, s.origin AS session_origin
		FROM messages m INDEXED BY idx_messages_native_journal_candidates
		LEFT JOIN source_sessions s ON s.session_file = m.session_file
		WHERE m.source = 'omp' AND ${UNCLAIMED_NATIVE_JOURNALS_SQL}`,
	agentsview: `SELECT m.*, s.agent AS session_agent, s.machine AS session_machine, s.host AS session_host, s.origin AS session_origin
		FROM messages m INDEXED BY idx_messages_native_journal_candidates
		CROSS JOIN source_sessions s
		WHERE m.source = 'agentsview' AND s.session_file = m.session_file
			AND s.agent = 'omp' AND ${UNCLAIMED_NATIVE_JOURNALS_SQL}`,
} as const;

/** Kept in two phases so persisted owners are restored before ordinary exact matching. */
export function createNativeZeroUsageReconciler(
	database: Database,
	options: { sessionWindowMs: number; clientWindowMs: number },
): {
	restore: () => PairingResult;
	pair: (journaledClients: ReadonlySet<string>) => PairingResult;
	exact: (requestId: string, messageId: number) => PairingResult;
} {
	const usageColumns = [
		"input_tokens",
		"output_tokens",
		"cache_read_tokens",
		"cache_write_tokens",
		"total_tokens",
		...REQUEST_PRICING_COLUMNS,
		"tokens_known",
		"estimated",
		"tokens_from_gateway",
		"gateway_status",
	];
	const updateUsage = database.query<{ id: number }, (number | string | null)[]>(`UPDATE messages
		SET ${usageColumns.map(column => `${column} = ?`).join(", ")}
		WHERE id = ? AND (${usageColumns.map(column => `${column} IS NOT ?`).join(" OR ")}) RETURNING id`);
	const updateGatewayStatus = database.query<{ id: number }, [string | null, number, string | null]>(
		"UPDATE messages SET gateway_status = ? WHERE id = ? AND gateway_status IS NOT ? RETURNING id",
	);
	const updateIdentity = database.query(`UPDATE messages SET provider = ?, route = ?
		WHERE id = ? AND (provider IS NOT ? OR route IS NOT ?)`);
	const observation = database.query<GatewayObservation, [string]>(
		"SELECT * FROM gateway_requests WHERE source_id = ?",
	);
	const canonical = `SELECT m.*, s.agent AS session_agent, s.machine AS session_machine, s.host AS session_host, s.origin AS session_origin
		FROM messages m LEFT JOIN source_sessions s ON s.session_file = m.session_file`;
	const owner = database.query<CanonicalJournal, [string, string, number, string, string, string]>(`${canonical}
		WHERE m.source = ? AND m.entry_id = ? AND m.timestamp = ? AND (? = 'omp' OR m.session_file = ?)
		ORDER BY CASE WHEN m.session_file = ? THEN 0 ELSE 1 END, m.id LIMIT 1`);
	const exactOwner = database.query<{ id: number }, [string]>(
		"SELECT id FROM messages WHERE source <> 'gateway' AND gateway_request_id = ? ORDER BY id LIMIT 1",
	);
	const hasScope = database.query<{ present: number }, [string, string]>(
		"SELECT 1 AS present FROM source_session_scopes WHERE session_file = ? AND scope = ?",
	);
	const claimed = database.query<{ source_id: string }, [number, string]>(
		"SELECT source_id FROM gateway_requests WHERE linked_message_id = ? AND source_id <> ?",
	);
	const pairFields = [
		"gateway_source_id",
		"entry_id",
		"entry_timestamp",
		"session_file",
		"local_source",
		"local_identity",
		"scope_kind",
		"scope_value",
		"usage_source",
		"original_provider",
		"original_model",
		"original_route",
		"original_raw_provider",
		"original_raw_model",
		"original_cost_provenance",
		"original_pricing_reason",
		"original_source_cost",
		"original_pricing_usage",
		"original_token_usage",
		"original_cost_input",
		"original_cost_output",
		"original_cost_cache_read",
		"original_cost_cache_write",
		"original_cost_total",
		"original_cost_no_cache_input",
		"original_cost_unpriced",
		"original_tokens_known",
		"original_estimated",
	] as const;
	const mutablePairFields = pairFields.filter(
		field =>
			field === "session_file" ||
			field === "usage_source" ||
			field === "scope_kind" ||
			field === "scope_value" ||
			field.startsWith("original_"),
	);
	const savePair = database.query(`INSERT INTO native_zero_usage_pairs (${pairFields.join(", ")})
		VALUES (${pairFields.map(() => "?").join(", ")}) ON CONFLICT(gateway_source_id) DO UPDATE SET
		${mutablePairFields.map(field => `${field} = excluded.${field}`).join(", ")}
		WHERE ${mutablePairFields.map(field => `native_zero_usage_pairs.${field} IS NOT excluded.${field}`).join(" OR ")}`);
	const removePair = database.query("DELETE FROM native_zero_usage_pairs WHERE gateway_source_id = ?");
	const unlink = database.query(`UPDATE gateway_requests SET linked_message_id = NULL,
		accounting_status = CASE WHEN promoted_message_id IS NULL THEN 'pending' ELSE 'gateway' END,
		needs_reconcile = 1 WHERE source_id = ? AND (linked_message_id IS NOT NULL OR needs_reconcile <> 1
			OR accounting_status IS NOT CASE WHEN promoted_message_id IS NULL THEN 'pending' ELSE 'gateway' END)`);
	const link = database.query(`UPDATE gateway_requests SET linked_message_id = ?, promoted_message_id = NULL,
		accounting_status = 'linked', request_class = ?, needs_reconcile = 0
		WHERE source_id = ? AND (linked_message_id IS NOT ? OR promoted_message_id IS NOT NULL
			OR accounting_status <> 'linked' OR request_class <> ? OR needs_reconcile <> 0)`);
	const settleLinks = database.query(`UPDATE gateway_requests SET needs_reconcile = 0
		WHERE needs_reconcile <> 0 AND accounting_status = 'linked' AND request_class = 'native-judge'
			AND linked_message_id IS NOT NULL AND promoted_message_id IS NULL
			AND EXISTS (SELECT 1 FROM native_zero_usage_pairs p
				JOIN messages m ON m.id = gateway_requests.linked_message_id
				WHERE p.gateway_source_id = gateway_requests.source_id
					AND m.source = p.local_source AND m.entry_id = p.entry_id AND m.timestamp = p.entry_timestamp
					AND m.is_model_usage = 1 AND m.gateway_status IS gateway_requests.status
					AND ((p.usage_source = 'gateway' AND m.tokens_from_gateway = 1)
						OR (p.usage_source = 'local' AND m.tokens_from_gateway = 0))
					AND (p.local_source = 'omp' OR m.session_file = p.session_file))`);
	const removePromotion = database.query<{ id: number }, [number]>(
		"DELETE FROM messages WHERE id = ? AND source = 'gateway' RETURNING id",
	);
	const attach = (request: GatewayObservation, journal: CanonicalJournal, pair: ZeroUsagePair): PairingResult => {
		if (pair.usage_source === "gateway" && journal.tokens_from_gateway === 0 && !isZeroUsage(journal)) {
			pair = rememberOriginal({ ...pair, usage_source: "local" }, journal);
			savePair.run(...pairFields.map(field => pair[field]));
		}
		if (pair.usage_source === "gateway") {
			const usage = requestTokenLegs({
				prompt: request.prompt_tokens,
				completion: request.completion_tokens,
				cacheRead: request.cache_read_tokens,
				cacheWrite: request.cache_write_tokens,
				total: request.total_tokens,
				objectType: request.object_type,
			});
			if (usage.known || journal.tokens_known !== 1 || isZeroUsage(journal)) {
				const values = wireUsage(request, pair, journal, usage);
				updateUsage.get(...values, journal.id, ...values);
			} else {
				// An incomplete refresh cannot erase already measured nonzero usage.
				updateGatewayStatus.get(request.status, journal.id, request.status);
			}
		} else {
			// A positive authoritative journal owns its entire usage and price.
			if (journal.provider === "unknown") {
				const identity = normalizeRequestIdentity({
					provider: request.provider ?? journal.provider,
					model: journal.model,
					route: request.route,
					rawProvider: journal.raw_provider ?? undefined,
					rawModel: journal.raw_model ?? undefined,
				});
				updateIdentity.run(identity.provider, identity.route, journal.id, identity.provider, identity.route);
			}
			updateGatewayStatus.get(request.status, journal.id, request.status);
		}
		const removed = request.promoted_message_id !== null && removePromotion.get(request.promoted_message_id) ? 1 : 0;
		const requestClass = classifyGatewayRequest(request);
		link.run(journal.id, requestClass, request.source_id, journal.id, requestClass);
		return { linked: request.linked_message_id === journal.id ? 0 : 1, removed };
	};
	const release = (pair: ZeroUsagePair, request: GatewayObservation | null, journal: CanonicalJournal | null) => {
		if (journal) {
			if (pair.usage_source === "gateway" && journal.tokens_from_gateway === 1) {
				const values = originalUsage(pair, journal);
				updateUsage.get(...values, journal.id, ...values);
			} else {
				if (
					pair.original_provider !== null &&
					pair.original_route !== null &&
					journal.model === pair.original_model &&
					journal.raw_provider === pair.original_raw_provider &&
					journal.raw_model === pair.original_raw_model
				) {
					updateIdentity.run(
						pair.original_provider,
						pair.original_route,
						journal.id,
						pair.original_provider,
						pair.original_route,
					);
				}
				updateGatewayStatus.get(null, journal.id, null);
			}
		}
		removePair.run(pair.gateway_source_id);
		if (request) unlink.run(request.source_id);
	};
	const scopeFile = (
		journal: CanonicalJournal,
		scope: string,
		rememberedFile: string,
		rememberedScope?: string,
	): string | null => {
		if (hasScope.get(journal.session_file, scope)) return journal.session_file;
		// The proven request belongs to the logical entry, not a later fork's
		// header. Reownership alone cannot contradict its persisted scope.
		if (rememberedScope === scope || hasScope.get(rememberedFile, scope)) return rememberedFile;
		return null;
	};
	const scopedFilter = `AND m.input_tokens = 0 AND m.output_tokens = 0 AND m.cache_read_tokens = 0
		AND m.cache_write_tokens = 0 AND m.total_tokens = 0
		AND EXISTS (SELECT 1 FROM source_session_scopes scopes WHERE scopes.session_file = m.session_file AND scopes.scope = ?)`;
	const scopedCandidates = database.query<CanonicalJournal, [number, number, string, number, number, string]>(
		`${NATIVE_CLIENT_CANDIDATES_SQL.omp} ${scopedFilter}
		UNION ALL ${NATIVE_CLIENT_CANDIDATES_SQL.agentsview} ${scopedFilter}`,
	);
	const localClientCandidates = database.query<CanonicalJournal, [number, number]>(NATIVE_CLIENT_CANDIDATES_SQL.omp);
	const externalClientCandidates = database.query<CanonicalJournal, [number, number]>(
		NATIVE_CLIENT_CANDIDATES_SQL.agentsview,
	);

	return {
		exact: (requestId, messageId) => {
			const request = observation.get(requestId);
			const journal = database.query<CanonicalJournal, [number]>(`${canonical} WHERE m.id = ?`).get(messageId);
			if (!request || !journal) return { linked: 0, removed: 0 };
			let pair = database
				.query<ZeroUsagePair, [string]>("SELECT * FROM native_zero_usage_pairs WHERE gateway_source_id = ?")
				.get(requestId);
			if (
				!pair ||
				pair.local_identity !==
					JSON.stringify(
						journal.source === "omp"
							? [journal.source, journal.entry_id, journal.timestamp]
							: [journal.source, journal.session_file, journal.entry_id, journal.timestamp],
					)
			) {
				if (pair) removePair.run(requestId);
				pair = rememberOriginal(
					{
						gateway_source_id: requestId,
						entry_id: journal.entry_id,
						entry_timestamp: journal.timestamp,
						session_file: journal.session_file,
						local_source: journal.source,
						local_identity: JSON.stringify(
							journal.source === "omp"
								? [journal.source, journal.entry_id, journal.timestamp]
								: [journal.source, journal.session_file, journal.entry_id, journal.timestamp],
						),
						scope_kind: "request-id",
						scope_value: requestId,
						usage_source: isZeroUsage(journal) && journal.cost_total === 0 ? "gateway" : "local",
					},
					journal,
				);
			}
			pair.scope_kind = "request-id";
			pair.scope_value = requestId;
			// Exact transport identity overrides old heuristic pairs for this entry.
			database
				.query("DELETE FROM native_zero_usage_pairs WHERE local_identity = ? AND gateway_source_id <> ?")
				.run(pair.local_identity, requestId);
			savePair.run(...pairFields.map(field => pair![field]));
			return attach(request, journal, pair);
		},
		restore: () => {
			const result: PairingResult = { linked: 0, removed: 0 };
			const retryObservations = new Set(
				database
					.query<{ source_id: string }, []>(
						`SELECT DISTINCT attempt.value AS source_id FROM messages m,
				json_each(COALESCE(m.gateway_request_ids, '[]')) attempt
				WHERE m.source <> 'gateway' AND attempt.value IS NOT m.gateway_request_id`,
					)
					.all()
					.map(row => row.source_id),
			);
			for (let pair of database
				.query<ZeroUsagePair, []>(
					"SELECT * FROM native_zero_usage_pairs ORDER BY entry_timestamp, entry_id, gateway_source_id",
				)
				.all()) {
				const request = observation.get(pair.gateway_source_id);
				const explicitOwner = request ? exactOwner.get(request.source_id) : null;
				const journal = owner.get(
					pair.local_source,
					pair.entry_id,
					pair.entry_timestamp,
					pair.local_source,
					pair.session_file,
					pair.session_file,
				);
				if (
					!request ||
					!journal ||
					(pair.scope_kind !== "request-id" &&
						(classifyGatewayRequest(request) !== "native-judge" ||
							!nativeIdentityCompatible(request, journal, pair))) ||
					isGatewayRequestInProgress(request.status) ||
					(journal.gateway_request_id !== null && journal.gateway_request_id !== request.source_id) ||
					(pair.scope_kind !== "request-id" &&
						journal.gateway_request_ids !== null &&
						JSON.parse(journal.gateway_request_ids).length > 0) ||
					(explicitOwner && explicitOwner.id !== journal.id) ||
					(!explicitOwner && retryObservations.has(pair.gateway_source_id)) ||
					(pair.scope_kind === "session" &&
						(!outcomesCompatible(request, journal) ||
							(journal.tokens_from_gateway === 0 && !isZeroUsage(journal)))) ||
					claimed.get(journal.id, request.source_id)
				) {
					release(pair, request, journal);
					continue;
				}
				const currentScope = sessionScope(request);
				let provenFile: string | null = journal.session_file;
				let valid: boolean;
				if (pair.scope_kind === "session") {
					provenFile = scopeFile(journal, pair.scope_value, pair.session_file, pair.scope_value);
					valid = (!currentScope || currentScope === pair.scope_value) && provenFile !== null;
				} else if (pair.scope_kind === "request-id") {
					valid = journal.gateway_request_id === request.source_id;
				} else {
					valid = request.virtual_key_name === pair.scope_value && clientScope(journal) === pair.scope_value;
					if (currentScope) {
						provenFile = scopeFile(journal, currentScope, pair.session_file);
						valid &&= provenFile !== null;
					}
				}
				const windowMs = pair.scope_kind === "session" ? options.sessionWindowMs : options.clientWindowMs;
				if (
					!valid ||
					provenFile === null ||
					(pair.scope_kind !== "request-id" && Math.abs(request.timestamp - journal.timestamp) > windowMs)
				) {
					release(pair, request, journal);
					continue;
				}
				if (pair.usage_source === "gateway" && journal.tokens_from_gateway === 0) {
					pair = rememberOriginal({ ...pair, usage_source: !isZeroUsage(journal) ? "local" : "gateway" }, journal);
				}
				pair.session_file = provenFile;
				savePair.run(...pairFields.map(field => pair[field]));
				const attached = attach(request, journal, pair);
				result.linked += attached.linked;
				result.removed += attached.removed;
			}
			return result;
		},
		pair: journaledClients => {
			const result: PairingResult = { linked: 0, removed: 0 };
			const edges: PairingEdge[] = [];
			for (const request of database
				.query<
					GatewayObservation,
					[]
				>(`SELECT * FROM gateway_requests g WHERE linked_message_id IS NULL AND retry_message_id IS NULL
					AND NOT EXISTS (SELECT 1 FROM native_zero_usage_pairs p WHERE p.gateway_source_id = g.source_id)
					ORDER BY timestamp, source_id`)
				.iterate()) {
				if (classifyGatewayRequest(request) !== "native-judge" || isGatewayRequestInProgress(request.status))
					continue;
				const scope = sessionScope(request);
				const client = request.virtual_key_name ?? "";
				if (!scope && (!journaledClients.has(client) || !Object.values(hostGatewayClients()).includes(client)))
					continue;
				const windowMs = scope ? options.sessionWindowMs : options.clientWindowMs;
				const start = request.timestamp - windowMs;
				const end = request.timestamp + windowMs;
				const candidates = scope
					? scopedCandidates.all(start, end, scope, start, end, scope)
					: [...localClientCandidates.all(start, end), ...externalClientCandidates.all(start, end)];
				for (const journal of candidates) {
					if (journal.gateway_request_id !== null && journal.gateway_request_id !== request.source_id) continue;
					if (!scope && clientScope(journal) !== client) continue;
					if (!nativeIdentityCompatible(request, journal)) continue;
					const compatibleOutcome = outcomesCompatible(request, journal);
					if (scope && !compatibleOutcome) continue;
					edges.push({
						request,
						journal,
						scopeKind: scope ? "session" : "client",
						scopeValue: scope || client,
						exactUsage:
							journal.tokens_known === 1 &&
							request.prompt_tokens !== null &&
							request.completion_tokens !== null &&
							journal.input_tokens + journal.cache_read_tokens + journal.cache_write_tokens ===
								request.prompt_tokens &&
							journal.output_tokens === request.completion_tokens,
						compatibleOutcome,
					});
				}
			}
			edges.sort((left, right) => {
				// Known session ownership is stronger than client-only attribution.
				if (left.scopeKind !== right.scopeKind) return left.scopeKind === "session" ? -1 : 1;
				if (left.scopeKind === "client") {
					const exactUsage = Number(right.exactUsage) - Number(left.exactUsage);
					if (exactUsage) return exactUsage;
					const compatibleOutcome = Number(right.compatibleOutcome) - Number(left.compatibleOutcome);
					if (compatibleOutcome) return compatibleOutcome;
				}
				const distance =
					Math.abs(left.request.timestamp - left.journal.timestamp) -
					Math.abs(right.request.timestamp - right.journal.timestamp);
				if (distance) return distance;
				if (left.request.timestamp !== right.request.timestamp) {
					return left.request.timestamp - right.request.timestamp;
				}
				if (left.request.source_id !== right.request.source_id) {
					return left.request.source_id < right.request.source_id ? -1 : 1;
				}
				if (left.journal.timestamp !== right.journal.timestamp) {
					return left.journal.timestamp - right.journal.timestamp;
				}
				if (left.journal.entry_id !== right.journal.entry_id) {
					return left.journal.entry_id < right.journal.entry_id ? -1 : 1;
				}
				return left.journal.id - right.journal.id;
			});
			const pairedGateways = new Set<string>();
			const pairedEntries = new Set<string>();
			for (const { request, journal, scopeKind, scopeValue } of edges) {
				const key = JSON.stringify(
					journal.source === "omp"
						? [journal.source, journal.entry_id, journal.timestamp]
						: [journal.source, journal.session_file, journal.entry_id, journal.timestamp],
				);
				if (pairedGateways.has(request.source_id) || pairedEntries.has(key)) continue;
				const pair: ZeroUsagePair = rememberOriginal(
					{
						gateway_source_id: request.source_id,
						entry_id: journal.entry_id,
						entry_timestamp: journal.timestamp,
						session_file: journal.session_file,
						local_source: journal.source,
						local_identity: key,
						scope_kind: scopeKind,
						scope_value: scopeValue,
						usage_source: scopeKind === "client" && !isZeroUsage(journal) ? "local" : "gateway",
					},
					journal,
				);
				savePair.run(...pairFields.map(field => pair[field]));
				const attached = attach(request, journal, pair);
				result.linked += attached.linked;
				result.removed += attached.removed;
				pairedGateways.add(request.source_id);
				pairedEntries.add(key);
			}
			// A later enrichment dirties nearby requests through the ordinary
			// message triggers, including owners attached earlier in this batch.
			// Settle only still-valid paired links after every canonical write.
			settleLinks.run();
			return result;
		},
	};
}
