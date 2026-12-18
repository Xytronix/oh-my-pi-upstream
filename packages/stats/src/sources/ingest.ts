import type { Database } from "bun:sqlite";
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isJudgmentApi } from "@oh-my-pi/pi-ai/judgment/native";
import { getConfigRootDir, isEnoent, isFsError, peekFileInflated } from "@oh-my-pi/pi-utils";
import { parseAllSessionEntries } from "../parser";
import { resolveRequestPricing } from "../pricing";
import {
	classifyGatewayRequest,
	gatewayRequestIds,
	INFERENCE_OBJECT_TYPES,
	isGatewayRequestInProgress,
	MESSAGE_INSERT,
	number,
	requestPricingValues,
	requestTokenLegs,
	serializeSourceCost,
	sessionMetadata,
	sourceCost,
	type SourceRecord,
	text,
	timestamp,
	tokens,
} from "./records";
import { reconcileExternalSources, type ReconcileOptions, type ReconcileResult } from "./reconcile";
import { canonicalProject, inferenceProjectIdForRemote } from "./projects";
import { deriveSessionTitle, subagentTaskName, userMessageText } from "./titles";
import {
	canonicalHost,
	normalizedSessionId,
	registerLocalSession,
	SESSION_PRECEDENCE_SQL,
	sourceSessionWinner,
	type SourceSessionMetadata,
	upsertSourceSession,
} from "./schema";

export interface ExternalSyncOptions extends ReconcileOptions {
	directory?: string;
	/**
	 * Wraps the reconciliation pass that follows ingest and session ownership;
	 * returning without calling `run` skips it. Reconciles unconditionally when omitted.
	 */
	reconcile?: (run: (now?: number) => ReconcileResult) => ReconcileResult;
	/**
	 * Whether session ownership must be reconciled after ingest (false when no
	 * stored row changed since the last full pass). Reconciles unconditionally when omitted.
	 */
	ownership?: () => boolean;
}

export interface ExternalSyncResult extends ReconcileResult {
	agentsview: number;
	gateway: number;
	ledger?: number;
	metadataChanges?: number;
}

interface SpoolOffset {
	offset: number;
	dev: number;
	ino: number;
	mtime_ms: number;
	size: number;
	checkpoint: string;
}

type FileStat = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs">;
type SourceWriter = (row: SourceRecord, file: string, generation: number) => number;
type SnapshotOrigin = "agentsview" | "ledger" | "supervisor";

interface SnapshotFile {
	path: string;
	directory: string;
	generation: number;
	committed_generation: number;
	complete: number;
	sha256: string | null;
}

interface SnapshotEntry {
	name: string;
	size: number;
	sha256: string;
}

interface SnapshotManifest {
	raw: string;
	files: SnapshotEntry[];
}

interface SnapshotInput {
	directory: string;
	stat?: FileStat;
	sha256?: string;
}

interface FileIngestResult {
	added: number;
	complete: boolean;
	stat: FileStat;
}

function fileScope(file: string): string {
	const stem = path.basename(file, ".jsonl");
	return /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(stem)?.[0] ?? stem;
}

/** Metadata comes from headers, never from the lossy encoded project directory. */
async function discoverLocalSessions(database: Database): Promise<number> {
	const refreshHeaders = !database.query("SELECT 1 FROM meta WHERE key = 'external_local_headers_v3'").get();
	const files = database
		.query<
			{ session_file: string; known_id: string | null; modified: number | null; parser_state: string | null },
			[number]
		>(
			`WITH RECURSIVE local_files(session_file) AS (
			SELECT MIN(session_file) FROM messages WHERE source = 'omp'
				AND session_file NOT LIKE 'ledger:%' AND session_file NOT LIKE 'supervisor:%'
			UNION ALL
			SELECT (SELECT MIN(session_file) FROM messages WHERE source = 'omp'
				AND session_file NOT LIKE 'ledger:%' AND session_file NOT LIKE 'supervisor:%'
				AND session_file > local_files.session_file)
			FROM local_files WHERE session_file IS NOT NULL
		)
		SELECT f.session_file, s.session_id AS known_id, f.last_modified AS modified, f.parser_state FROM file_offsets f
		LEFT JOIN source_sessions s ON s.session_file = f.session_file
		LEFT JOIN source_local_headers h ON h.session_file = f.session_file
		WHERE f.session_file NOT LIKE 'ledger:%' AND f.session_file NOT LIKE 'supervisor:%'
			AND (s.session_file IS NULL OR h.mtime_ms IS NOT f.last_modified)
		UNION
		SELECT f.session_file, NULL AS known_id, NULL AS modified, NULL AS parser_state FROM local_files f
		WHERE f.session_file IS NOT NULL
			AND NOT EXISTS (SELECT 1 FROM file_offsets o WHERE o.session_file = f.session_file)
			AND NOT EXISTS (SELECT 1 FROM source_sessions s WHERE s.session_file = f.session_file)
		UNION
		SELECT s.session_file, s.session_id AS known_id, f.last_modified AS modified, f.parser_state FROM source_sessions s
			LEFT JOIN file_offsets f ON f.session_file = s.session_file
			WHERE s.origin = 'transcript' AND ? = 1`,
		)
		.all(refreshHeaders ? 1 : 0);
	const gitCache = new Map<string, Promise<{ gitRoot?: string; gitRemote?: string }>>();
	const parentHeaders = new Map<string, Promise<string | null>>();
	const gitFacts = (cwd: string) => {
		let facts = gitCache.get(cwd);
		if (!facts) {
			facts = (async () => {
				const git = async (args: string[]): Promise<string | undefined> => {
					try {
						const process = Bun.spawn(["git", "-C", cwd, ...args], {
							stdout: "pipe",
							stderr: "ignore",
							env: { ...Bun.env, GIT_OPTIONAL_LOCKS: "0" },
						});
						const output = await new Response(process.stdout).text();
						return (await process.exited) === 0 ? output.trim() || undefined : undefined;
					} catch (error) {
						if (isEnoent(error)) return undefined;
						throw error;
					}
				};
				const gitRoot = await git(["rev-parse", "--show-toplevel"]);
				return gitRoot ? { gitRoot, gitRemote: await git(["config", "--get", "remote.origin.url"]) } : {};
			})();
			gitCache.set(cwd, facts);
		}
		return facts;
	};
	const saveHeader = database.query(
		"INSERT OR REPLACE INTO source_local_headers (session_file, mtime_ms) VALUES (?, ?)",
	);
	let count = 0;
	for (const { session_file: sessionFile, known_id: knownId, modified, parser_state: stateJson } of files) {
		if (/^(?:ledger|agentsview|bifrost|supervisor):/u.test(sessionFile)) continue;
		let parserState: SourceRecord = {};
		if (stateJson) {
			try {
				parserState = JSON.parse(stateJson);
			} catch {
				/* Replay replaces malformed legacy state. */
			}
		}
		let init: SourceRecord = {};
		let header: SourceRecord = {};
		let title: string | null = null;
		let firstUserText: string | null = null;
		const captured = parserState.localMetadata;
		if (captured && typeof captured === "object" && !Array.isArray(captured)) {
			const local = captured as SourceRecord;
			if (local.header && typeof local.header === "object" && !Array.isArray(local.header)) {
				header = local.header as SourceRecord;
				title = text(local.title);
			}
		} else {
			try {
				const entries = await peekFileInflated(sessionFile, 65_536, head => parseAllSessionEntries(head));
				header = (entries.find(entry => entry.type === "session") ?? {}) as SourceRecord;
				init = (entries.find(entry => entry.type === "session_init") ?? {}) as SourceRecord;
				for (const entry of entries) {
					if ((entry.type === "title" || entry.type === "title_change") && "title" in entry)
						title = text(entry.title);
					const turn: unknown = firstUserText === null && "message" in entry ? entry.message : null;
					if (turn && typeof turn === "object" && "role" in turn && turn.role === "user")
						firstUserText = "content" in turn ? userMessageText(turn.content) : null;
				}
			} catch (error) {
				// A tracked path that vanished or no longer opens as a file (EISDIR, EACCES) keeps its stored identity.
				if (!isFsError(error)) throw error;
			}
		}
		const id = text(header.id) ?? knownId ?? fileScope(sessionFile);
		const parent = text(header.parentSession);
		let parentId = text(header.inferenceParentId);
		if (!parentId && parent) {
			const previous = database
				.query<{ parent_session_id: string | null; metadata_json: string | null }, [string]>(
					"SELECT parent_session_id, metadata_json FROM source_sessions WHERE session_file = ?",
				)
				.get(sessionFile);
			const metadata = previous?.metadata_json ? (JSON.parse(previous.metadata_json) as SourceRecord) : {};
			if (metadata.parent_session_path === parent) parentId = previous?.parent_session_id ?? null;
		}
		if (!parentId && parent) {
			if (!/[\\/]/u.test(parent) && !parent.endsWith(".jsonl")) parentId = parent;
			else {
				const parentKey = path.resolve(path.dirname(sessionFile), parent);
				let resolved = parentHeaders.get(parentKey);
				if (!resolved) {
					resolved = (async () => {
						const cached = database
							.query<{ session_id: string }, [string]>(
								"SELECT session_id FROM source_sessions WHERE session_file = ?",
							)
							.get(parent);
						if (cached) return cached.session_id;
						for (const candidate of new Set([parent, path.resolve(path.dirname(sessionFile), parent)])) {
							try {
								const header = (
									await peekFileInflated(candidate, 65_536, head => parseAllSessionEntries(head))
								).find(entry => entry.type === "session") as SourceRecord | undefined;
								if (text(header?.id)) return text(header?.id);
							} catch (error) {
								if (!isEnoent(error)) throw error;
							}
						}
						const suffix = fileScope(parent);
						return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(suffix) ? suffix : null;
					})();
					parentHeaders.set(parentKey, resolved);
				}
				parentId = await resolved;
			}
		}
		const scopes = [fileScope(sessionFile)];
		if (parentId) scopes.push(parentId);
		if (parent) scopes.push(fileScope(parent));
		const directoryId = fileScope(path.dirname(sessionFile));
		if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(directoryId)) scopes.push(directoryId);
		const cwd = text(header.cwd);
		const git = cwd ? await gitFacts(cwd) : {};
		const gitRemote = text(header.gitRemote) ?? git.gitRemote;
		const metadata = sessionMetadata(header.metadata);
		if (parent) metadata.parent_session_path = parent;
		const project = header.inferenceProject as SourceRecord | undefined;
		if (text(project?.id)) metadata.inference_project = project!.id;
		else if (gitRemote) metadata.inference_project = inferenceProjectIdForRemote(gitRemote) ?? undefined;
		Object.assign(
			metadata,
			sessionMetadata({
				model_selector: parserState.modelSelector,
				initial_model_selector: parserState.initialModelSelector,
				model_selectors: parserState.modelSelectors,
			}),
		);
		registerLocalSession(database, sessionFile, id, scopes, {
			agent: text(header.agent) ?? text(parserState.agentName) ?? text(init.agent),
			parentSessionId: parentId,
			title: deriveSessionTitle({
				recorded: [title, text(header.title)],
				taskName: parentId ? subagentTaskName(sessionFile) : null,
				firstUserText,
			}),
			cwd,
			gitRoot: text(header.gitRoot) ?? git.gitRoot,
			gitRemote,
			project: text(header.project),
			startedAt: timestamp(header.timestamp),
			endedAt: timestamp(header.endedAt),
			metadata,
		});
		if (modified !== null) saveHeader.run(sessionFile, modified);
		count++;
	}
	if (refreshHeaders)
		database.query("INSERT OR IGNORE INTO meta (key, value) VALUES ('external_local_headers_v3', 'complete')").run();
	return count;
}

function record(line: string, file: string, offset: number): SourceRecord {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		throw new Error(`Invalid stats source JSON at ${file}:${offset}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Invalid stats source record at ${file}:${offset}`);
	}
	return parsed as SourceRecord;
}

function gatewayWriter(database: Database, now: number): (row: SourceRecord) => number {
	const fields = [
		"source_id",
		"timestamp",
		"object_type",
		"request_class",
		"provider",
		"model",
		"virtual_key_name",
		"user_agent",
		"app",
		"session_id",
		"host",
		"raw_host",
		"project",
		"parent_session_id",
		"agent_name",
		"purpose",
		"metadata_json",
		"prompt_tokens",
		"completion_tokens",
		"total_tokens",
		"cache_read_tokens",
		"cache_write_tokens",
		"cost",
		"latency",
		"upstream_latency",
		"status",
		"stop_reason",
		"error_details",
		"number_of_retries",
		"fallback_index",
		"route",
		"raw_provider",
		"raw_model",
		"cost_provenance",
		"pricing_reason",
		"source_cost",
		"ingested_at",
	];
	const mutable = fields.filter(field => field !== "source_id" && field !== "ingested_at");
	const insert = database.query<
		{ source_id: string },
		(string | number | null)[]
	>(`INSERT INTO gateway_requests (${fields.join(",")})
		VALUES (${fields.map(() => "?").join(",")}) ON CONFLICT(source_id) DO UPDATE SET
		${mutable.map(field => `${field}=excluded.${field}`).join(",")},
		linked_message_id=NULL, retry_message_id=NULL, accounting_status='pending', needs_reconcile=1
		WHERE ${mutable.map(field => `gateway_requests.${field} IS NOT excluded.${field}`).join(" OR ")}
		RETURNING source_id`);
	return row => {
		const objectType = text(row.object_type);
		if (!objectType || INFERENCE_OBJECT_TYPES[objectType] !== true) return 0;
		if (isGatewayRequestInProgress(row.status)) return 0;
		const id = text(row.source_id);
		const time = timestamp(row.timestamp);
		if (id === null || time === null) throw new Error("Gateway stats record requires source_id and timestamp");
		// Printable percent signs are unchanged by the header encoder: raw values
		// are not reversibly URL encoded and must never be blindly decoded.
		const metadata = sessionMetadata(row.metadata);
		const rawHost = text(metadata.host) ?? text(row.host);
		const host = rawHost ? canonicalHost(rawHost, database) : null;
		const project = text(metadata.project) ?? text(row.project);
		if (project) metadata.inference_project = project;
		const parent = text(metadata["parent-session"]) ?? text(row.parent_session_id);
		const agent = text(metadata.agent) ?? text(row.agent);
		const purpose = text(metadata.purpose) ?? text(row.purpose);
		const sessionId = text(row.session_id);
		upsertSourceSession(database, `bifrost:${id}`, sessionId ?? `gateway:${id}`, {
			source: "gateway",
			origin: "gateway",
			host,
			machine: rawHost,
			parentSessionId: parent,
			agent,
			project,
			startedAt: time,
			endedAt: time,
			ingestedAt: now,
			metadata: { ...metadata, ...(rawHost ? { raw_host: rawHost } : {}) },
		});
		const read = tokens(row.cache_read_tokens);
		const write = tokens(row.cache_write_tokens);
		const prompt = tokens(row.prompt_tokens);
		const output = tokens(row.completion_tokens);
		const total = tokens(row.total_tokens);
		const usage = requestTokenLegs({
			prompt,
			completion: output,
			cacheRead: read,
			cacheWrite: write,
			total,
			objectType,
		});
		const cost = number(row.cost);
		const sourceCost = serializeSourceCost(cost === null ? undefined : { total: cost });
		const pricing = resolveRequestPricing({
			provider: text(row.provider) ?? "unknown",
			model: text(row.model) ?? "unknown",
			source: "gateway",
			route: text(row.route) ?? undefined,
			rawProvider: text(row.raw_provider) ?? undefined,
			rawModel: text(row.raw_model) ?? undefined,
			timestamp: time,
			status: text(row.status),
			stopReason: text(row.stop_reason),
			tokensKnown: usage.known,
			usage: { ...usage, cost: cost === null ? undefined : { total: cost } },
		});
		const request = insert.get(
			id,
			time,
			objectType,
			classifyGatewayRequest({ ...row, provider: pricing.provider, model: pricing.model }),
			pricing.provider,
			pricing.model,
			text(row.virtual_key_name),
			text(row.user_agent),
			text(row.app),
			text(row.session_id),
			host,
			rawHost,
			project,
			parent,
			agent,
			purpose,
			Object.keys(metadata).length ? JSON.stringify(metadata) : null,
			prompt,
			output,
			total,
			read,
			write,
			pricing.unpriced ? null : pricing.cost.total,
			number(row.latency),
			number(row.upstream_latency),
			text(row.status),
			text(row.stop_reason),
			null,
			tokens(row.number_of_retries),
			tokens(row.fallback_index),
			pricing.route,
			pricing.rawProvider,
			pricing.rawModel,
			pricing.provenance,
			pricing.reason,
			sourceCost,
			now,
		);
		return request ? 1 : 0;
	};
}

/** Persist only the public payload-free ledger fields, including suppressed origins for replay. */
const EXTERNAL_FIELDS = [
	"schema_version",
	"kind",
	"session_id",
	"host",
	"parent_session_id",
	"agent",
	"machine",
	"cwd",
	"git_root",
	"git_remote",
	"project",
	"title",
	"started_at",
	"ended_at",
	"file_path",
	"entry_id",
	"ordinal",
	"timestamp",
	"provider",
	"model",
	"raw_provider",
	"raw_model",
	"route",
	"api",
	"input_tokens",
	"output_tokens",
	"cache_read_tokens",
	"cache_write_tokens",
	"total_tokens",
	"stop_reason",
	"error_class",
	"is_model_usage",
	"gateway_request_id",
	"gateway_request_ids",
	"model_selector",
	"tool_call_id",
	"tool",
	"is_error",
	"duration_ms",
	"estimated",
] as const;

function externalRecord(row: SourceRecord): SourceRecord {
	const clean: SourceRecord = {};
	for (const key of EXTERNAL_FIELDS) {
		const value = row[key];
		if (typeof value === "string")
			clean[key] = value.slice(0, key === "title" ? 200 : key === "error_class" ? 160 : 4096);
		else if (typeof value === "number" || typeof value === "boolean" || value === null) clean[key] = value;
	}
	clean.gateway_request_ids = gatewayRequestIds(row.gateway_request_ids);
	clean.cost = sourceCost(row.cost);
	clean.metadata = { ...sessionMetadata(row), ...sessionMetadata(row.metadata) };
	if (row.kind !== "session") {
		const metadata = clean.metadata as SourceRecord;
		delete metadata.model_selector;
		delete metadata.initial_model_selector;
		delete metadata.model_selectors;
	}
	if (row.kind === "session" || text(row.first_message) || text(row.display_name) || text(row.session_name)) {
		// AgentsView names first, then a non-boilerplate title, then the first meaningful user line.
		const title = deriveSessionTitle({
			recorded: [text(row.display_name), text(row.session_name), text(clean.title)],
			firstUserText: text(row.first_message),
		});
		if (title) clean.title = title;
	}
	return clean;
}

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Supervisor publications are session facts only, never a second journal. */
function supervisorRecord(input: SourceRecord): SourceRecord | null {
	if (input.schema_version !== 1 || input.kind !== "session") {
		throw new Error("Supervisor stats metadata requires schema_version=1 and kind=session only");
	}
	const id = text(input.session_id);
	if (!id || !SESSION_UUID.test(id)) return null;
	const row: SourceRecord = { schema_version: 1, kind: "session", session_id: id.toLowerCase(), agent: "omp" };
	for (const key of ["host", "cwd", "title"] as const) {
		const value = text(input[key]);
		if (value) row[key] = value.slice(0, key === "title" ? 200 : 4096);
	}
	const parent = text(input.parent_session_id);
	if (parent && SESSION_UUID.test(parent)) row.parent_session_id = parent.toLowerCase();
	for (const key of ["started_at", "ended_at"] as const) {
		const value = timestamp(input[key]);
		if (value !== null) row[key] = value;
	}
	const nested =
		input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata)
			? (input.metadata as SourceRecord)
			: {};
	const metadata: SourceRecord = { supervisor_only: true, transcript_fidelity: "supervisor-metadata" };
	for (const key of [
		"supervisor_job_id",
		"supervisor_job_ids",
		"supervisor_machine",
		"supervisor_status",
		"root_session_id",
		"initial_model_selector",
		"model_selector",
		"model_selectors",
	] as const) {
		const value = nested[key] ?? input[key];
		if (key === "root_session_id") {
			if (typeof value === "string" && SESSION_UUID.test(value)) metadata[key] = value.toLowerCase();
		} else if (key === "supervisor_job_ids" || key === "model_selectors") {
			if (Array.isArray(value)) {
				metadata[key] = value
					.filter((item): item is string => typeof item === "string")
					.slice(0, 64)
					.map(item => item.slice(0, 2048));
			}
		} else if (typeof value === "string" && value.length) metadata[key] = value.slice(0, 2048);
	}
	row.metadata = metadata;
	return row;
}

function externalWriter(database: Database, now: number, origin: SnapshotOrigin, ledgerHost?: string): SourceWriter {
	const source = origin === "agentsview" ? "agentsview" : "omp";
	const insert = database.query<{ id: number }, (string | number | null)[]>(`${MESSAGE_INSERT} RETURNING id`);
	const own = database.query(`INSERT INTO source_file_memberships (path, session_file, entry_id, generation)
		VALUES (?, ?, ?, ?) ON CONFLICT(path, session_file, entry_id) DO UPDATE SET generation=excluded.generation
		WHERE source_file_memberships.generation <> excluded.generation`);
	const save =
		database.query(`INSERT INTO source_external_records (path, session_file, kind, entry_id, generation, row_json)
		VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(path, session_file, kind, entry_id) DO UPDATE SET
		generation=excluded.generation, row_json=excluded.row_json
		WHERE generation <> excluded.generation OR row_json <> excluded.row_json`);
	const tool = database.query(`INSERT INTO tool_calls (session_file, entry_id, tool_call_id, folder, tool_name,
		model, provider, timestamp, agent_type, calls_in_turn, args_chars, result_chars, is_error, duration_ms)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, ?, ?)
		ON CONFLICT(session_file, tool_call_id) DO UPDATE SET entry_id=excluded.entry_id, folder=excluded.folder,
		tool_name=excluded.tool_name, model=excluded.model, provider=excluded.provider, timestamp=excluded.timestamp,
		agent_type=excluded.agent_type, result_chars=excluded.result_chars, is_error=excluded.is_error, duration_ms=excluded.duration_ms
		WHERE tool_calls.entry_id IS NOT excluded.entry_id OR tool_calls.folder IS NOT excluded.folder
			OR tool_calls.tool_name IS NOT excluded.tool_name OR tool_calls.model IS NOT excluded.model
			OR tool_calls.provider IS NOT excluded.provider OR tool_calls.timestamp IS NOT excluded.timestamp
			OR tool_calls.agent_type IS NOT excluded.agent_type OR tool_calls.result_chars IS NOT excluded.result_chars
			OR tool_calls.is_error IS NOT excluded.is_error OR tool_calls.duration_ms IS NOT excluded.duration_ms`);
	return (inputRow, file, generation) => {
		if (text(inputRow.agent) === "bifrost") return 0;
		if (
			origin === "ledger" &&
			(inputRow.schema_version !== 1 || !["session", "message", "tool"].includes(String(inputRow.kind)))
		) {
			throw new Error("Host stats ledger requires schema_version=1 and kind=session|message|tool");
		}
		// Supervisor rows are sanitized before the complete guarded publication is committed.
		const row = origin === "supervisor" ? inputRow : externalRecord(inputRow);
		const sessionId = text(row.session_id);
		if (!sessionId) throw new Error("Stats source record requires session_id");
		const normalizedId = normalizedSessionId(sessionId);
		const host = canonicalHost(
			ledgerHost ?? text(row.host) ?? text(row.machine),
			origin === "supervisor" ? undefined : database,
		);
		if (ledgerHost && text(row.host) && canonicalHost(text(row.host), database) !== host) {
			throw new Error(`Host stats ledger host disagrees with publication directory: ${ledgerHost}`);
		}
		const sessionFile =
			origin === "supervisor"
				? `supervisor:${normalizedId}`
				: origin === "ledger"
					? `ledger:${host}:${normalizedId}`
					: `agentsview:${sessionId}`;
		const kind = text(row.kind) ?? "message";
		if (!["session", "message", "tool"].includes(kind)) return 0;
		const ordinal =
			typeof row.ordinal === "number" && Number.isSafeInteger(row.ordinal) ? String(row.ordinal) : text(row.ordinal);
		const entryId =
			kind === "session"
				? normalizedId
				: kind === "tool"
					? (text(row.tool_call_id) ?? text(row.entry_id))
					: (text(row.entry_id) ?? ordinal);
		if (!entryId) throw new Error("Stats usage/tool record requires entry_id or ordinal");
		const metadata = origin === "supervisor" ? (row.metadata as SourceRecord) : sessionMetadata(row.metadata);
		const rawHost = text(row.host) ?? text(row.machine);
		if (rawHost && origin !== "supervisor") metadata.raw_host = rawHost;
		if (!text(metadata.inference_project) && text(row.git_remote)) {
			metadata.inference_project = inferenceProjectIdForRemote(text(row.git_remote)!) ?? undefined;
		}
		if (text(row.file_path)) metadata.file_path = row.file_path;
		const parent = text(row.parent_session_id);
		const sessionInput: SourceSessionMetadata = {
			source,
			origin,
			host,
			machine: text(row.machine) ?? ledgerHost,
			agent: text(row.agent),
			parentSessionId: parent,
			title: text(row.title),
			cwd: text(row.cwd),
			gitRoot: text(row.git_root),
			gitRemote: text(row.git_remote),
			project: text(row.project),
			filePath: text(row.file_path),
			startedAt: timestamp(row.started_at),
			endedAt: timestamp(row.ended_at),
			metadata,
			ingestedAt: now,
		};
		upsertSourceSession(database, sessionFile, normalizedId, sessionInput);
		save.run(file, sessionFile, kind, entryId, generation, JSON.stringify(row));
		if (kind === "message") own.run(file, sessionFile, entryId, generation);
		if (kind === "session") return 0;
		if (sourceSessionWinner(database, normalizedId) !== sessionFile) return 0;
		const time = timestamp(row.timestamp) ?? 0;
		const folder = text(row.cwd) ?? text(row.project) ?? `${origin}/${host}`;
		if (kind === "tool") {
			const name = text(row.tool);
			const toolId = text(row.tool_call_id);
			if (!name || !toolId) throw new Error("Host stats tool record requires tool and tool_call_id");
			const toolEntryId = (text(row.entry_id) ?? toolId).replace(/:tool:\d+$/u, "");
			tool.run(
				sessionFile,
				toolEntryId,
				toolId,
				folder,
				name,
				text(row.model) ?? "unknown",
				text(row.provider) ?? "unknown",
				time,
				parent ? "subagent" : "main",
				typeof row.is_error === "boolean" ? Number(row.is_error) : null,
				number(row.duration_ms),
			);
			return 0;
		}
		const usage = requestTokenLegs({
			input: row.input_tokens,
			completion: row.output_tokens,
			cacheRead: row.cache_read_tokens,
			cacheWrite: row.cache_write_tokens,
			total: row.total_tokens,
			objectType: row.object_type,
		});
		const explicitProvider = text(row.provider)?.trim() ?? "";
		const provider = explicitProvider || text(row.agent) || "unknown";
		const api = text(row.api) ?? (origin === "ledger" ? "unknown" : "agentsview");
		const modelUsage =
			row.is_model_usage === true && (origin === "ledger" || (explicitProvider !== "" && isJudgmentApi(api)));
		const known = usage.known;
		const cost = sourceCost(row.cost);
		const pricing = resolveRequestPricing({
			provider,
			model: text(row.model) ?? "unknown",
			source,
			route: text(row.route) ?? undefined,
			rawProvider: text(row.raw_provider) ?? undefined,
			rawModel: text(row.raw_model) ?? undefined,
			timestamp: time,
			status: text(row.status),
			stopReason: text(row.stop_reason),
			tokensKnown: known,
			usage: { ...usage, cost },
		});
		const message = insert.get(
			sessionFile,
			entryId,
			folder,
			modelUsage || origin === "ledger" ? api : "agentsview",
			time,
			number(row.duration_ms),
			text(row.stop_reason) ?? (modelUsage ? "unknown" : "stop"),
			text(row.error_class),
			usage.input,
			usage.output,
			usage.cacheRead,
			usage.cacheWrite,
			usage.totalTokens,
			parent ? "subagent" : "main",
			source,
			row.estimated === true || row.estimated === 1 ? 1 : 0,
			known ? 1 : 0,
			modelUsage ? 1 : 0,
			text(row.model_selector),
			text(row.gateway_request_id),
			JSON.stringify(gatewayRequestIds(row.gateway_request_ids)),
			...requestPricingValues(pricing, serializeSourceCost(cost)),
		);
		return message ? 1 : 0;
	};
}

/** A consumed lower-priority spool can regain ownership after a guarded retraction. */
function reconcileSessionOwners(
	database: Database,
	now: number,
): { ledger: number; agentsview: number; removed: number } {
	return database.transaction(() => {
		let ledger = 0;
		let agentsview = 0;
		let removed = 0;
		const direct = database.query<{ count: number }, []>("SELECT changes() AS count");
		for (const session of database
			.query<
				{
					session_file: string;
					host: string;
					cwd: string | null;
					git_root: string | null;
					git_remote: string | null;
					project_id: string | null;
				},
				[]
			>(
				"SELECT session_file, host, cwd, git_root, git_remote, project_id FROM source_sessions WHERE origin <> 'supervisor'",
			)
			.all()) {
			const host = canonicalHost(session.host, database);
			if (host === session.host) continue;
			const project = canonicalProject({
				host,
				cwd: session.cwd,
				gitRoot: session.git_root,
				gitRemote: session.git_remote,
			});
			database
				.query(`UPDATE source_sessions SET host = ?,
				project_id = CASE WHEN project_id IS NULL OR project_id LIKE 'path:%' THEN ? ELSE project_id END,
				project_name = CASE WHEN project_id IS NULL OR project_id LIKE 'path:%' THEN ? ELSE project_name END
				WHERE session_file = ?`)
				.run(host, project.id, project.name, session.session_file);
		}
		for (const row of database
			.query<{ raw_host: string }, []>("SELECT DISTINCT raw_host FROM gateway_requests WHERE raw_host IS NOT NULL")
			.all()) {
			const host = canonicalHost(row.raw_host, database);
			database
				.query("UPDATE gateway_requests SET host = ? WHERE raw_host = ? AND host IS NOT ?")
				.run(host, row.raw_host, host);
		}
		const sessions = database
			.query<{ session_id: string; session_file: string; origin: string; host: string }, []>(
				`SELECT session_id, session_file, origin, host FROM source_sessions WHERE origin <> 'gateway'
			ORDER BY ${SESSION_PRECEDENCE_SQL}, session_file`,
			)
			.all();
		const winners = new Map<string, (typeof sessions)[number]>();
		const previous = database.query<{ session_file: string }, [string]>(
			"SELECT session_file FROM source_session_owners WHERE session_id = ?",
		);
		const save = database.query(
			"INSERT OR REPLACE INTO source_session_owners (session_id, session_file) VALUES (?, ?)",
		);
		for (const session of sessions) {
			const winner = winners.get(session.session_id);
			if (winner) {
				if (winner.origin === "transcript" && session.origin === "transcript") continue;
				database.query("DELETE FROM messages WHERE session_file = ?").run(session.session_file);
				removed += direct.get()?.count ?? 0;
				database.query("DELETE FROM tool_calls WHERE session_file = ?").run(session.session_file);
				continue;
			}
			winners.set(session.session_id, session);
		}
		for (const [id, winner] of winners) {
			if (previous.get(id)?.session_file !== winner.session_file) {
				if (winner.origin !== "transcript" && winner.origin !== "supervisor") {
					const writer = externalWriter(
						database,
						now,
						winner.origin as "ledger" | "agentsview",
						winner.origin === "ledger" ? winner.host : undefined,
					);
					for (const row of database
						.query<{ path: string; generation: number; row_json: string }, [string]>(
							"SELECT path, generation, row_json FROM source_external_records WHERE session_file = ? ORDER BY kind, entry_id, path",
						)
						.all(winner.session_file)) {
						const added = writer(JSON.parse(row.row_json), row.path, row.generation);
						if (winner.origin === "ledger") ledger += added;
						else agentsview += added;
					}
				}
				save.run(id, winner.session_file);
			}
		}
		// The same immutable journal entry can supply missing correlation facts
		// without transferring its authoritative usage to the imported origin.
		const messageOwner = database.query<
			{
				id: number;
				gateway_request_id: string | null;
				gateway_request_ids: string | null;
				model_selector: string | null;
			},
			[string, string, number]
		>(
			`SELECT m.id, m.gateway_request_id, m.gateway_request_ids, m.model_selector FROM messages m
			JOIN source_sessions s ON s.session_file = m.session_file WHERE s.session_id = ? AND m.entry_id = ?
				AND m.timestamp = ? AND m.source <> 'gateway'
			ORDER BY CASE s.origin WHEN 'transcript' THEN 0 WHEN 'ledger' THEN 1 ELSE 2 END, m.id LIMIT 1`,
		);
		const enrichMessage = database.query(`UPDATE messages SET gateway_request_id = ?, gateway_request_ids = ?,
			model_selector = ? WHERE id = ? AND (gateway_request_id IS NOT ? OR gateway_request_ids IS NOT ? OR model_selector IS NOT ?)`);
		for (const imported of database
			.query<{ session_id: string; row_json: string }, []>(
				`SELECT s.session_id, r.row_json FROM source_external_records r JOIN source_sessions s ON s.session_file = r.session_file
			WHERE r.kind = 'message' AND (json_extract(r.row_json, '$.gateway_request_id') IS NOT NULL
				OR json_array_length(json_extract(r.row_json, '$.gateway_request_ids')) > 0
				OR json_extract(r.row_json, '$.model_selector') IS NOT NULL)
			ORDER BY CASE s.origin WHEN 'ledger' THEN 0 ELSE 1 END, r.path, r.entry_id`,
			)
			.all()) {
			const row = JSON.parse(imported.row_json) as SourceRecord;
			const entry = text(row.entry_id);
			const time = timestamp(row.timestamp);
			if (!entry || time === null || entry.startsWith("line:")) continue;
			const owner = messageOwner.get(imported.session_id, entry, time);
			if (!owner) continue;
			const primary = text(row.gateway_request_id);
			if (owner.gateway_request_id && primary && owner.gateway_request_id !== primary) continue;
			const ids = gatewayRequestIds(owner.gateway_request_ids ? JSON.parse(owner.gateway_request_ids) : []);
			const attempts = [...new Set([...ids, ...gatewayRequestIds(row.gateway_request_ids)])];
			const resultId = owner.gateway_request_id ?? primary;
			const serialized = attempts.length ? JSON.stringify(attempts) : owner.gateway_request_ids;
			const selector = owner.model_selector ?? text(row.model_selector);
			enrichMessage.run(resultId, serialized, selector, owner.id, resultId, serialized, selector);
		}
		// Usage precedence and project evidence are independent: a host ledger's
		// factual remote outranks a copied transcript's cwd-only project.
		const metadataFields = [
			"parent_session_id",
			"agent_name",
			"title",
			"cwd",
			"git_root",
			"git_remote",
			"project_id",
			"project_name",
			"started_at",
			"ended_at",
			"metadata_json",
		] as const;
		const supervisorSessions = database
			.query<{ session_id: string; host: string; cwd: string | null }, []>(
				"SELECT session_id, host, cwd FROM source_sessions WHERE origin = 'supervisor'",
			)
			.all();
		const supervisorIds = new Set(supervisorSessions.map(session => session.session_id));
		const details = database
			.query<Record<string, string | number | null>, []>(
				`SELECT * FROM source_sessions WHERE origin <> 'supervisor' ORDER BY ${SESSION_PRECEDENCE_SQL}, session_file`,
			)
			.all();
		type Facts = (typeof details)[number];
		const projectRank = (row: Facts) => (row.git_remote ? 3 : row.git_root ? 2 : row.cwd ? 1 : 0);
		const facts = new Map<string, Facts>();
		const aliases = new Map<string, Facts[]>();
		// Project roots by host, then by root path. Order is the original list position: the first anchor of the longest
		// matching root wins, so a lookup must visit its matches in that order.
		type Anchor = { root: string; project: Facts; order: number };
		const anchors = new Map<string, Map<string, Anchor[]>>();
		let anchorOrder = 0;
		const comparablePath = (value: string) =>
			/^[A-Za-z]:[/\\]|^[/\\]{2}/u.test(value) ? value.replaceAll("\\", "/").toLowerCase() : value;
		for (const session of details) {
			const id = session.session_id as string;
			const group = aliases.get(id);
			if (group) group.push(session);
			else aliases.set(id, [session]);
			if (session.git_remote && session.project_id) {
				const root = session.git_root ?? session.cwd;
				if (typeof root === "string") {
					const roots = anchors.get(session.host as string) ?? new Map<string, Anchor[]>();
					const key = comparablePath(root);
					const list = roots.get(key) ?? [];
					list.push({ root: key, project: session, order: anchorOrder++ });
					roots.set(key, list);
					anchors.set(session.host as string, roots);
				}
			}
			const winner = facts.get(id);
			if (!winner) {
				facts.set(id, { ...session });
				continue;
			}
			if (projectRank(session) > projectRank(winner)) {
				winner.project_id = session.project_id;
				winner.project_name = session.project_name;
				winner.git_remote = session.git_remote;
				if (winner.host === session.host && winner.git_root === null) winner.git_root = session.git_root;
			}
			for (const field of metadataFields) {
				if (field === "metadata_json") {
					if (session.metadata_json)
						winner.metadata_json = JSON.stringify({
							...JSON.parse(session.metadata_json as string),
							...(winner.metadata_json ? JSON.parse(winner.metadata_json as string) : {}),
						});
				} else if (winner[field] === null && session[field] !== null) winner[field] = session[field];
			}
		}
		for (const [id, winner] of facts) {
			if (winner.git_remote) continue;
			const factual = canonicalProject({
				host: winner.host as string,
				cwd: winner.cwd as string | null,
				gitRoot: winner.git_root as string | null,
			});
			const inference =
				winner.origin === "gateway" && winner.metadata_json
					? text((JSON.parse(winner.metadata_json as string) as SourceRecord).inference_project)
					: null;
			if (!factual.id && inference) {
				winner.project_id = `inference:${inference}`;
				winner.project_name = null;
			} else if (factual.id || !(winner.project_id as string | null)?.startsWith("inference:")) {
				winner.project_id = factual.id;
				winner.project_name = factual.name;
			}
			let best: { root: string; project: Facts } | null = null;
			let ambiguous = false;
			for (const alias of aliases.get(id)!) {
				if (alias.host !== winner.host) continue;
				const actualPath = alias.git_root ?? alias.cwd;
				if (typeof actualPath !== "string") continue;
				const roots = anchors.get(alias.host as string);
				if (!roots) continue;
				const candidatePath = comparablePath(actualPath);
				// The roots that contain the path: the path itself and each ancestor, with and without its trailing
				// slash. A per-anchor prefix scan here was quadratic in sessions and dominated every full sync.
				const matched = new Set([candidatePath]);
				for (let slash = candidatePath.indexOf("/"); slash !== -1; slash = candidatePath.indexOf("/", slash + 1)) {
					matched.add(candidatePath.slice(0, slash));
					matched.add(candidatePath.slice(0, slash + 1));
				}
				const matches = [...matched].flatMap(root => roots.get(root) ?? []).sort((a, b) => a.order - b.order);
				for (const anchor of matches) {
					if (!best || anchor.root.length > best.root.length) {
						best = anchor;
						ambiguous = false;
					} else if (
						anchor.root.length === best.root.length &&
						anchor.project.project_id !== best.project.project_id
					)
						ambiguous = true;
				}
			}
			if (best && !ambiguous) {
				winner.project_id = best.project.project_id;
				winner.project_name = best.project.project_name;
			}
		}
		const enrich = database.query(`UPDATE source_sessions SET ${metadataFields.map(field => `${field} = ?`).join(",")}
			WHERE session_file = ? AND (${metadataFields.map(field => `${field} IS NOT ?`).join(" OR ")})`);
		for (const session of details) {
			const winner = facts.get(session.session_id as string)!;
			const enriched = { ...session };
			for (const field of metadataFields) {
				if (field === "project_id" || field === "project_name") {
					if (session.origin !== "gateway" || !supervisorIds.has(session.session_id as string))
						enriched[field] = winner[field];
				} else if (field === "git_remote" && winner.git_remote) enriched[field] = winner.git_remote;
				else if ((field === "cwd" || field === "git_root") && session.host !== winner.host) continue;
				else if (field === "metadata_json" && winner.metadata_json)
					enriched[field] = JSON.stringify({
						...JSON.parse(winner.metadata_json as string),
						...(session.metadata_json ? JSON.parse(session.metadata_json as string) : {}),
					});
				else if (enriched[field] === null) enriched[field] = winner[field];
			}
			const values = metadataFields.map(field => enriched[field]);
			enrich.run(...values, session.session_file, ...values);
		}
		// Supervisor keeps its own reversible facts, but every UUID shares the
		// actual owner's canonical project without inventing a root or remote.
		const supervisorProject = database.query(`UPDATE source_sessions SET project_id = ?, project_name = ?
			WHERE session_id = ? AND origin IN ('supervisor', 'gateway')
				AND (project_id IS NOT ? OR project_name IS NOT ?)`);
		for (const session of supervisorSessions) {
			const owner = facts.get(session.session_id);
			const project =
				owner && owner.origin !== "gateway"
					? { id: owner.project_id, name: owner.project_name }
					: canonicalProject({ host: session.host, cwd: session.cwd });
			supervisorProject.run(project.id, project.name, session.session_id, project.id, project.name);
		}
		database.run(`INSERT OR IGNORE INTO source_session_scopes (session_file, scope)
			SELECT owner.session_file, scopes.scope FROM source_session_scopes scopes
			JOIN source_sessions alias ON alias.session_file = scopes.session_file
			JOIN source_sessions owner ON owner.session_id = alias.session_id
			WHERE owner.origin NOT IN ('gateway', 'supervisor') AND alias.origin NOT IN ('gateway', 'supervisor')`);
		database.run(
			"DELETE FROM source_session_owners WHERE session_id NOT IN (SELECT session_id FROM source_sessions)",
		);
		return { ledger, agentsview, removed };
	})();
}

async function checkpoint(handle: fs.FileHandle, offset: number): Promise<string> {
	const start = Math.max(0, offset - 256);
	const bytes = new Uint8Array(offset - start);
	const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
	return Bun.hash(bytes.subarray(0, bytesRead)).toString(16);
}

function sameFile(left: FileStat, right: FileStat): boolean {
	return (
		left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs
	);
}

function matchesOffset(stat: FileStat, saved: SpoolOffset): boolean {
	return (
		stat.dev === saved.dev && stat.ino === saved.ino && stat.size === saved.size && stat.mtimeMs === saved.mtime_ms
	);
}

/** Each bounded transaction persists rows, ownership and cursor together; partial lines wait. */
async function ingestFile(
	database: Database,
	file: string,
	write: SourceWriter,
	snapshot?: SnapshotInput,
): Promise<FileIngestResult> {
	const handle = await fs.open(file, "r");
	try {
		const stat = await handle.stat();
		if (snapshot?.stat && !sameFile(stat, snapshot.stat)) return { added: 0, complete: false, stat };
		const previous = database
			.query<SpoolOffset, [string]>("SELECT * FROM source_file_offsets WHERE path = ?")
			.get(file);
		const state = snapshot
			? database.query<SnapshotFile, [string]>("SELECT * FROM source_snapshot_files WHERE path = ?").get(file)
			: null;
		let offset = previous?.offset ?? 0;
		const reset =
			!previous ||
			(snapshot !== undefined && !state) ||
			(snapshot?.sha256 !== undefined && snapshot.sha256 !== state?.sha256) ||
			previous.dev !== stat.dev ||
			previous.ino !== stat.ino ||
			stat.size < previous.size ||
			(stat.size === previous.size && stat.mtimeMs !== previous.mtime_ms) ||
			previous.checkpoint !== (await checkpoint(handle, offset));
		if (reset) offset = 0;
		const generation = snapshot ? (state?.generation ?? 0) + (reset ? 1 : 0) : 0;
		if (
			!reset &&
			offset === stat.size &&
			(!snapshot || (state?.complete === 1 && state.sha256 === (snapshot.sha256 ?? null)))
		)
			return { added: 0, complete: true, stat };
		const save = database.query(`INSERT OR REPLACE INTO source_file_offsets
			(path, offset, dev, ino, mtime_ms, size, checkpoint) VALUES (?, ?, ?, ?, ?, ?, ?)`);
		const saveSnapshot = snapshot
			? database.query(`INSERT INTO source_snapshot_files (path, directory, generation, complete, sha256)
				VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET directory=excluded.directory,
				generation=excluded.generation, complete=excluded.complete, sha256=excluded.sha256`)
			: null;
		let added = 0;
		let position = offset;
		let pending = "";
		let rows: SourceRecord[] = [];
		let savedOffset = previous?.offset ?? 0;
		let savedComplete = state?.complete ?? 0;
		let savedSha256 = state?.sha256 ?? null;
		let saved = false;
		const decoder = new TextDecoder();
		const buffer = new Uint8Array(256 * 1024);
		const flush = async (complete = false) => {
			const hash = await checkpoint(handle, offset);
			const sha256 = complete ? (snapshot?.sha256 ?? null) : null;
			database.transaction(() => {
				for (const row of rows) added += write(row, file, generation);
				save.run(file, offset, stat.dev, stat.ino, stat.mtimeMs, stat.size, hash);
				if (snapshot) saveSnapshot!.run(file, snapshot.directory, generation, complete ? 1 : 0, sha256);
			})();
			rows = [];
			savedOffset = offset;
			savedComplete = complete ? 1 : 0;
			savedSha256 = sha256;
			saved = true;
		};
		while (position < stat.size) {
			const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - position), position);
			if (bytesRead === 0) break;
			position += bytesRead;
			pending += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
			let start = 0;
			let newline = pending.indexOf("\n", start);
			while (newline !== -1) {
				const line = pending.slice(start, newline);
				const nextOffset = offset + Buffer.byteLength(line, "utf8") + 1;
				if (line.trim()) rows.push(record(line, file, offset));
				offset = nextOffset;
				start = newline + 1;
				if (rows.length >= 512) await flush();
				newline = pending.indexOf("\n", start);
			}
			pending = pending.slice(start);
		}
		const complete = offset === stat.size && sameFile(stat, await handle.stat());
		if (
			rows.length > 0 ||
			offset !== savedOffset ||
			(!saved && (reset || !previous || !matchesOffset(stat, previous))) ||
			(snapshot &&
				(savedComplete !== Number(complete) || savedSha256 !== (complete ? (snapshot.sha256 ?? null) : null)))
		)
			await flush(complete);
		return { added, complete, stat };
	} finally {
		await handle.close();
	}
}

async function spoolFiles(directory: string): Promise<string[] | null> {
	try {
		return (await fs.readdir(directory, { withFileTypes: true }))
			.filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"))
			.map(entry => path.join(directory, entry.name))
			.sort();
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/** undefined means an unguarded, manually supplied spool; null means an invalid publication. */
async function snapshotManifest(directory: string): Promise<SnapshotManifest | null | undefined> {
	let raw: string;
	try {
		raw = await Bun.file(path.join(directory, ".snapshot.json")).text();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const manifest = parsed as SourceRecord;
	if (manifest.version !== 1 || !Array.isArray(manifest.files)) return null;
	const files: SnapshotEntry[] = [];
	const names = new Set<string>();
	for (const entry of manifest.files) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
		const { name, size, sha256 } = entry as SourceRecord;
		if (
			typeof name !== "string" ||
			!/^(?:\d{8}|ledger)\.jsonl$/.test(name) ||
			names.has(name) ||
			typeof size !== "number" ||
			!Number.isSafeInteger(size) ||
			size < 0 ||
			typeof sha256 !== "string" ||
			!/^[a-f0-9]{64}$/.test(sha256)
		)
			return null;
		names.add(name);
		files.push({ name, size, sha256 });
	}
	files.sort((left, right) => left.name.localeCompare(right.name));
	return { raw, files };
}

/** Hash changed publications only; unchanged syncs inspect metadata and bounded checkpoints. */
async function validateSnapshot(
	database: Database,
	directory: string,
	files: readonly string[],
	manifest: SnapshotManifest,
): Promise<Map<string, FileStat> | null> {
	if (
		files.length !== manifest.files.length ||
		!files.every((file, index) => file === path.join(directory, manifest.files[index]!.name))
	)
		return null;
	const cached = database.query<SpoolOffset & { sha256: string | null; complete: number }, [string]>(
		`SELECT o.*, s.sha256, s.complete FROM source_file_offsets o
		JOIN source_snapshot_files s ON s.path = o.path WHERE o.path = ?`,
	);
	const validated = new Map<string, FileStat>();
	for (const entry of manifest.files) {
		const file = path.join(directory, entry.name);
		const stat = await fs.stat(file);
		if (stat.size !== entry.size) return null;
		const previous = cached.get(file);
		if (
			!previous ||
			previous.complete !== 1 ||
			previous.offset !== stat.size ||
			previous.sha256 !== entry.sha256 ||
			!matchesOffset(stat, previous)
		) {
			const hash = new Bun.CryptoHasher("sha256");
			let size = 0;
			let lastByte = 10;
			for await (const bytes of Bun.file(file).stream()) {
				hash.update(bytes);
				size += bytes.length;
				if (bytes.length) lastByte = bytes[bytes.length - 1]!;
			}
			if (
				size !== entry.size ||
				lastByte !== 10 ||
				hash.digest("hex") !== entry.sha256 ||
				!sameFile(stat, await fs.stat(file))
			)
				return null;
		}
		validated.set(file, stat);
	}
	return validated;
}

/** Commit all retractions together, after every file in the publication is complete. */
function commitSnapshot(
	database: Database,
	directory: string,
	files: readonly string[],
	origin: SnapshotOrigin,
	manifest?: SnapshotManifest,
): number {
	const current = new Set(files);
	const states = database
		.query<SnapshotFile, [string]>("SELECT * FROM source_snapshot_files WHERE directory = ?")
		.all(directory);
	const stale = states.filter(state => !current.has(state.path) || state.generation !== state.committed_generation);
	return database.transaction(() => {
		// Bun's run().changes includes trigger writes; SQLite changes() counts only the statement's own rows.
		const directChanges = database.query<{ count: number }, []>("SELECT changes() AS count");
		let removed = 0;
		if (stale.length) {
			database.run(`CREATE TEMP TABLE IF NOT EXISTS source_snapshot_retractions (
				session_file TEXT NOT NULL, entry_id TEXT NOT NULL, PRIMARY KEY(session_file, entry_id)
			) WITHOUT ROWID`);
			database.run(`CREATE TEMP TABLE IF NOT EXISTS source_snapshot_sessions (
				session_file TEXT PRIMARY KEY
			) WITHOUT ROWID`);
			database.run("DELETE FROM source_snapshot_sessions");
			database.run("DELETE FROM source_snapshot_retractions");
			const collect = database.query(`INSERT OR IGNORE INTO source_snapshot_retractions
				SELECT session_file, entry_id FROM source_file_memberships WHERE path = ? AND generation <> ?`);
			const affected = database.query(`INSERT OR IGNORE INTO source_snapshot_sessions
				SELECT session_file FROM source_external_records WHERE path = ? AND generation <> ?
				UNION SELECT session_file FROM source_file_memberships WHERE path = ? AND generation <> ?`);
			const forget = database.query("DELETE FROM source_file_memberships WHERE path = ? AND generation <> ?");
			const forgetRecords = database.query("DELETE FROM source_external_records WHERE path = ? AND generation <> ?");
			const committed = database.query(
				"UPDATE source_snapshot_files SET committed_generation = generation WHERE path = ?",
			);
			const forgetFile = database.query("DELETE FROM source_snapshot_files WHERE path = ?");
			const forgetOffset = database.query("DELETE FROM source_file_offsets WHERE path = ?");
			for (const state of stale) {
				// Generation -1 removes all memberships for an intentionally removed partition.
				const generation = current.has(state.path) ? state.generation : -1;
				affected.run(state.path, generation, state.path, generation);
				collect.run(state.path, generation);
				forget.run(state.path, generation);
				forgetRecords.run(state.path, generation);
				if (generation === -1) {
					forgetFile.run(state.path);
					forgetOffset.run(state.path);
				} else committed.run(state.path);
			}
			database
				.query(`DELETE FROM messages WHERE (source = 'agentsview' OR session_file LIKE 'ledger:%') AND id IN (
				SELECT m.id FROM source_snapshot_retractions r JOIN messages m
					ON m.session_file = r.session_file AND m.entry_id = r.entry_id
				WHERE NOT EXISTS (SELECT 1 FROM source_file_memberships owner
					WHERE owner.session_file = r.session_file AND owner.entry_id = r.entry_id)
			)`)
				.run();
			removed = directChanges.get()!.count;
			database.run("DELETE FROM source_snapshot_retractions");
			database.run(`DELETE FROM tool_calls WHERE session_file IN (
				SELECT session_file FROM source_snapshot_sessions)
				AND NOT EXISTS (SELECT 1 FROM source_external_records r WHERE r.session_file = tool_calls.session_file
					AND r.kind = 'tool' AND r.entry_id = tool_calls.tool_call_id)`);
			database.run(`DELETE FROM source_session_scopes WHERE session_file IN (
				SELECT s.session_file FROM source_sessions s WHERE s.origin IN ('ledger', 'agentsview', 'supervisor')
				AND s.session_file IN (SELECT session_file FROM source_snapshot_sessions)
				AND NOT EXISTS (SELECT 1 FROM source_external_records r WHERE r.session_file = s.session_file)
				AND NOT EXISTS (SELECT 1 FROM source_file_memberships m WHERE m.session_file = s.session_file))`);
			database.run(`DELETE FROM source_sessions WHERE origin IN ('ledger', 'agentsview', 'supervisor')
				AND session_file IN (SELECT session_file FROM source_snapshot_sessions)
				AND NOT EXISTS (SELECT 1 FROM source_external_records r WHERE r.session_file = source_sessions.session_file)
				AND NOT EXISTS (SELECT 1 FROM source_file_memberships m WHERE m.session_file = source_sessions.session_file)`);
			database.run("DELETE FROM source_snapshot_sessions");
		}
		// Old caches lack per-message file provenance. Wait for every known legacy
		// root before removing unowned rows, including when another root is absent.
		const initialized =
			database
				.query<{ initialized: number }, [string]>(
					"SELECT initialized FROM source_snapshot_roots WHERE directory = ?",
				)
				.get(directory)?.initialized === 1;
		database
			.query(`INSERT INTO source_snapshot_roots (directory, manifest, guarded, initialized) VALUES (?, ?, ?, 1)
			ON CONFLICT(directory) DO UPDATE SET manifest=excluded.manifest, guarded=excluded.guarded, initialized=1
			WHERE source_snapshot_roots.manifest IS NOT excluded.manifest
				OR source_snapshot_roots.guarded <> excluded.guarded
				OR source_snapshot_roots.initialized <> 1`)
			.run(directory, manifest?.raw ?? null, manifest ? 1 : 0);
		if (
			origin === "agentsview" &&
			!initialized &&
			!database.query("SELECT 1 FROM source_snapshot_roots WHERE initialized = 0 LIMIT 1").get()
		) {
			database
				.query(`DELETE FROM messages WHERE source = 'agentsview'
				AND NOT EXISTS (SELECT 1 FROM source_file_memberships owner
					WHERE owner.session_file = messages.session_file AND owner.entry_id = messages.entry_id)`)
				.run();
			removed += directChanges.get()!.count;
		}
		return removed;
	})();
}

/** Stage only allowlisted metadata; publish it atomically after all guards still match. */
async function syncSupervisorSnapshot(
	database: Database,
	directory: string,
	files: readonly string[],
	manifest: SnapshotManifest,
	validated: ReadonlyMap<string, FileStat>,
	now: number,
): Promise<{ added: number; removed: number }> {
	const unchanged = { added: 0, removed: 0 };
	const staged: {
		file: string;
		stat: FileStat;
		generation: number;
		checkpoint: string;
		sha256: string;
		rows: SourceRecord[];
	}[] = [];
	const cached = database.query<SpoolOffset & SnapshotFile, [string]>(
		`SELECT o.*, s.generation, s.complete, s.sha256 FROM source_file_offsets o
		JOIN source_snapshot_files s ON s.path = o.path WHERE o.path = ?`,
	);
	for (const [index, file] of files.entries()) {
		const stat = validated.get(file)!;
		const sha256 = manifest.files[index]!.sha256;
		const previous = cached.get(file);
		if (
			previous?.complete === 1 &&
			previous.offset === stat.size &&
			previous.sha256 === sha256 &&
			matchesOffset(stat, previous)
		)
			continue;
		const handle = await fs.open(file, "r");
		try {
			if (!sameFile(stat, await handle.stat())) return unchanged;
			const rows: SourceRecord[] = [];
			const buffer = new Uint8Array(256 * 1024);
			const decoder = new TextDecoder();
			let position = 0;
			let offset = 0;
			let pending = "";
			while (position < stat.size) {
				const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - position), position);
				if (bytesRead === 0) return unchanged;
				position += bytesRead;
				pending += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
				let start = 0;
				let newline = pending.indexOf("\n", start);
				while (newline !== -1) {
					const line = pending.slice(start, newline);
					if (line.trim()) {
						const row = supervisorRecord(record(line, file, offset));
						if (row) rows.push(row);
					}
					offset += Buffer.byteLength(line, "utf8") + 1;
					start = newline + 1;
					newline = pending.indexOf("\n", start);
				}
				pending = pending.slice(start);
			}
			if (offset !== stat.size || !sameFile(stat, await handle.stat())) return unchanged;
			staged.push({
				file,
				stat,
				generation: (previous?.generation ?? 0) + 1,
				checkpoint: await checkpoint(handle, stat.size),
				sha256,
				rows,
			});
		} finally {
			await handle.close();
		}
	}
	const latestFiles = await spoolFiles(directory);
	if (
		latestFiles === null ||
		files.length !== latestFiles.length ||
		!files.every((file, index) => file === latestFiles[index]) ||
		(await snapshotManifest(directory))?.raw !== manifest.raw
	)
		return unchanged;
	for (const [file, stat] of validated) {
		if (!sameFile(stat, await fs.stat(file))) return unchanged;
	}
	return database.transaction(() => {
		const write = externalWriter(database, now, "supervisor");
		const saveOffset = database.query(`INSERT OR REPLACE INTO source_file_offsets
			(path, offset, dev, ino, mtime_ms, size, checkpoint) VALUES (?, ?, ?, ?, ?, ?, ?)`);
		const saveSnapshot =
			database.query(`INSERT INTO source_snapshot_files (path, directory, generation, complete, sha256)
			VALUES (?, ?, ?, 1, ?) ON CONFLICT(path) DO UPDATE SET directory=excluded.directory,
			generation=excluded.generation, complete=1, sha256=excluded.sha256`);
		for (const entry of staged) {
			for (const row of entry.rows) write(row, entry.file, entry.generation);
			saveOffset.run(
				entry.file,
				entry.stat.size,
				entry.stat.dev,
				entry.stat.ino,
				entry.stat.mtimeMs,
				entry.stat.size,
				entry.checkpoint,
			);
			saveSnapshot.run(entry.file, directory, entry.generation, entry.sha256);
		}
		return { added: 0, removed: commitSnapshot(database, directory, files, "supervisor", manifest) };
	})();
}

async function syncSnapshotSource(
	database: Database,
	directory: string,
	now: number,
	origin: SnapshotOrigin,
	host?: string,
): Promise<{ added: number; removed: number }> {
	const unchanged = { added: 0, removed: 0 };
	const files = await spoolFiles(directory);
	if (files === null) return unchanged;
	const manifest = await snapshotManifest(directory);
	if (manifest === null) return unchanged;
	if (origin === "supervisor" && manifest === undefined) return unchanged;
	const rootState = database
		.query<{ guarded: number; initialized: number }, [string]>(
			"SELECT guarded, initialized FROM source_snapshot_roots WHERE directory = ?",
		)
		.get(directory);
	if (manifest === undefined && (rootState?.guarded === 1 || (files.length === 0 && rootState?.initialized !== 1)))
		return unchanged;
	let added = 0;
	try {
		const validated = manifest ? await validateSnapshot(database, directory, files, manifest) : undefined;
		if (validated === null) return unchanged;
		if (origin === "supervisor") {
			return await syncSupervisorSnapshot(database, directory, files, manifest!, validated!, now);
		}
		const writer = externalWriter(database, now, origin, host);
		const observed = new Map<string, FileStat>();
		let complete = true;
		for (const [index, file] of files.entries()) {
			const result = await ingestFile(database, file, writer, {
				directory,
				stat: validated?.get(file),
				sha256: manifest?.files[index]?.sha256,
			});
			added += result.added;
			complete &&= result.complete;
			observed.set(file, result.stat);
		}
		const latestFiles = await spoolFiles(directory);
		if (
			!complete ||
			latestFiles === null ||
			files.length !== latestFiles.length ||
			!files.every((file, index) => file === latestFiles[index])
		)
			return { added, removed: 0 };
		const latest = await snapshotManifest(directory);
		if (latest === null || latest?.raw !== manifest?.raw) return { added, removed: 0 };
		for (const [file, stat] of observed) {
			if (!sameFile(stat, await fs.stat(file))) return { added, removed: 0 };
		}
		return { added, removed: commitSnapshot(database, directory, files, origin, manifest) };
	} catch (error) {
		// A publication may atomically replace/remove a day while it is being read.
		if (isEnoent(error)) return { added, removed: 0 };
		throw error;
	}
}

/** Run after transcript sync and under the same cross-process stats lock. */
export async function syncExternalSources(
	database: Database,
	options: ExternalSyncOptions = {},
): Promise<ExternalSyncResult> {
	const now = options.now ?? Date.now();
	const revision = database.query<{ version: number }, []>(
		"SELECT version FROM source_metadata_revision WHERE singleton = 1",
	);
	const metadataStart = revision.get()!.version;
	const directory = path.resolve(
		options.directory ?? process.env.PI_STATS_SOURCES_DIR ?? path.join(getConfigRootDir(), "stats-sources"),
	);
	const mark = database.query("INSERT OR REPLACE INTO source_ingests (source, ingested_at) VALUES (?, ?)");
	if (await discoverLocalSessions(database)) mark.run("omp", now);
	let ledgerAdded = 0;
	let ledgerRemoved = 0;
	const ledgerMetadataStart = revision.get()!.version;
	const hosts = await fs.readdir(path.join(directory, "hosts"), { withFileTypes: true }).catch(error => {
		if (isEnoent(error)) return [];
		throw error;
	});
	for (const entry of hosts) {
		if (!entry.isDirectory()) continue;
		const host = entry.name;
		const ledger = await syncSnapshotSource(database, path.join(directory, "hosts", host), now, "ledger", host);
		ledgerAdded += ledger.added;
		ledgerRemoved += ledger.removed;
	}
	if (ledgerAdded > 0 || ledgerRemoved > 0 || revision.get()!.version !== ledgerMetadataStart) mark.run("omp", now);
	const agentsviewMetadataStart = revision.get()!.version;
	const agentsview = await syncSnapshotSource(database, path.join(directory, "agentsview"), now, "agentsview");
	const result: ExternalSyncResult = {
		agentsview: agentsview.added,
		gateway: 0,
		linked: 0,
		promoted: 0,
		removed: agentsview.removed + ledgerRemoved,
	};
	if (agentsview.added > 0 || agentsview.removed > 0 || revision.get()!.version !== agentsviewMetadataStart)
		mark.run("agentsview", now);
	const supervisorMetadataStart = revision.get()!.version;
	const supervisor = await syncSnapshotSource(database, path.join(directory, "supervisor"), now, "supervisor");
	result.removed += supervisor.removed;
	if (revision.get()!.version !== supervisorMetadataStart) mark.run("omp", now);
	const writer = gatewayWriter(database, now);
	for (const file of (await spoolFiles(path.join(directory, "bifrost"))) ?? []) {
		const { added } = await ingestFile(database, file, writer);
		result.gateway += added;
		if (added > 0) mark.run("gateway", now);
	}
	// Ownership reads only stored rows: with none written since the last pass, it would rewrite nothing.
	const ownership =
		options.ownership?.() === false
			? { ledger: 0, agentsview: 0, removed: 0 }
			: reconcileSessionOwners(database, now);
	result.removed += ownership.removed;
	result.agentsview += ownership.agentsview;
	if (ledgerAdded + ownership.ledger > 0) result.ledger = ledgerAdded + ownership.ledger;
	const reconcile = (now?: number) => reconcileExternalSources(database, { ...options, now: now ?? options.now });
	const reconciled = options.reconcile ? options.reconcile(reconcile) : reconcile();
	result.linked = reconciled.linked;
	result.promoted = reconciled.promoted;
	result.removed += reconciled.removed;
	const metadataChanges = revision.get()!.version - metadataStart;
	if (metadataChanges > 0) result.metadataChanges = metadataChanges;
	return result;
}
