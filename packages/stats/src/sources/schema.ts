import type { Database } from "bun:sqlite";
import * as path from "node:path";
import { hostname } from "node:os";
import { classifyGatewayRequest, GATEWAY_IN_PROGRESS_STATUSES, type GatewayRequestMetadata } from "./records";
import { canonicalProject } from "./projects";

/** Additive migrations: existing transcript rows remain the authoritative `omp` source. */
export function ensureSourceSchema(database: Database): void {
	const columns = new Set(
		(database.query("PRAGMA table_info(messages)").all() as { name: string }[]).map(column => column.name),
	);
	for (const [name, definition] of [
		["source", "TEXT NOT NULL DEFAULT 'omp'"],
		["estimated", "INTEGER NOT NULL DEFAULT 0"],
		["tokens_known", "INTEGER NOT NULL DEFAULT 1"],
		["is_model_usage", "INTEGER NOT NULL DEFAULT 0"],
		["tokens_from_gateway", "INTEGER NOT NULL DEFAULT 0"],
		["gateway_status", "TEXT"],
		["route", "TEXT NOT NULL DEFAULT 'direct'"],
		["raw_provider", "TEXT"],
		["raw_model", "TEXT"],
		["cost_provenance", "TEXT"],
		["pricing_reason", "TEXT"],
		["source_cost", "TEXT"],
		["pricing_usage", "TEXT"],
		["gateway_request_id", "TEXT"],
		["model_selector", "TEXT"],
		["gateway_request_ids", "TEXT"],
	] as const) {
		if (!columns.has(name)) database.run(`ALTER TABLE messages ADD COLUMN ${name} ${definition}`);
	}
	const pairColumns = database.query("PRAGMA table_info(native_zero_usage_pairs)").all() as { name: string }[];
	if (pairColumns.length > 0 && !pairColumns.some(column => column.name === "usage_source")) {
		database.run("ALTER TABLE native_zero_usage_pairs ADD COLUMN usage_source TEXT NOT NULL DEFAULT 'gateway'");
	}
	if (pairColumns.length > 0) {
		for (const name of [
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
		]) {
			if (!pairColumns.some(column => column.name === name)) {
				database.run(`ALTER TABLE native_zero_usage_pairs ADD COLUMN ${name} TEXT`);
			}
		}
	}
	const gatewayColumns = new Set(
		(database.query("PRAGMA table_info(gateway_requests)").all() as { name: string }[]).map(column => column.name),
	);
	if (gatewayColumns.size > 0 && !gatewayColumns.has("accounting_status")) {
		database.transaction(() => {
			database.run("ALTER TABLE gateway_requests ADD COLUMN accounting_status TEXT NOT NULL DEFAULT 'pending'");
			database.run(`UPDATE gateway_requests SET accounting_status = CASE
				WHEN linked_message_id IS NOT NULL THEN 'linked'
				WHEN promoted_message_id IS NOT NULL THEN 'gateway' ELSE 'pending' END,
				needs_reconcile = CASE WHEN linked_message_id IS NULL THEN 1 ELSE needs_reconcile END`);
			database.run("DROP TRIGGER IF EXISTS source_reconcile_gateway_unlink");
			database.run("DROP TRIGGER IF EXISTS source_reconcile_delete");
		})();
	}
	if (gatewayColumns.size > 0 && !gatewayColumns.has("request_class")) {
		database.run("ALTER TABLE gateway_requests ADD COLUMN request_class TEXT NOT NULL DEFAULT 'unknown'");
	}
	if (gatewayColumns.size > 0) {
		for (const [name, definition] of [
			["route", "TEXT NOT NULL DEFAULT 'bifrost'"],
			["raw_provider", "TEXT"],
			["raw_model", "TEXT"],
			["cost_provenance", "TEXT"],
			["pricing_reason", "TEXT"],
			["source_cost", "TEXT"],
			["host", "TEXT"],
			["raw_host", "TEXT"],
			["project", "TEXT"],
			["parent_session_id", "TEXT"],
			["agent_name", "TEXT"],
			["purpose", "TEXT"],
			["metadata_json", "TEXT"],
			["retry_message_id", "INTEGER"],
		] as const) {
			if (!gatewayColumns.has(name)) database.run(`ALTER TABLE gateway_requests ADD COLUMN ${name} ${definition}`);
		}
	}
	database.run(`
		CREATE INDEX IF NOT EXISTS idx_messages_source_timestamp ON messages(source, timestamp);
		CREATE INDEX IF NOT EXISTS idx_messages_source_session_file ON messages(source, session_file);
		CREATE INDEX IF NOT EXISTS idx_messages_gateway_request ON messages(gateway_request_id)
			WHERE gateway_request_id IS NOT NULL;
		CREATE INDEX IF NOT EXISTS idx_messages_route_timestamp ON messages(route, timestamp);
		CREATE INDEX IF NOT EXISTS idx_messages_native_journal_candidates
			ON messages(source, timestamp) WHERE is_model_usage = 1 AND tokens_from_gateway = 0;
		CREATE INDEX IF NOT EXISTS idx_messages_usage_match
			ON messages(output_tokens, timestamp) WHERE source <> 'gateway';
		CREATE TABLE IF NOT EXISTS gateway_requests (
			source_id TEXT PRIMARY KEY,
			timestamp INTEGER NOT NULL,
			object_type TEXT NOT NULL,
			request_class TEXT NOT NULL DEFAULT 'unknown',
			provider TEXT,
			model TEXT,
			route TEXT NOT NULL DEFAULT 'bifrost',
			raw_provider TEXT,
			raw_model TEXT,
			cost_provenance TEXT,
			pricing_reason TEXT,
			source_cost TEXT,
			virtual_key_name TEXT,
			user_agent TEXT,
			app TEXT,
			session_id TEXT,
			host TEXT,
			raw_host TEXT,
			project TEXT,
			parent_session_id TEXT,
			agent_name TEXT,
			purpose TEXT,
			metadata_json TEXT,
			prompt_tokens INTEGER,
			completion_tokens INTEGER,
			total_tokens INTEGER,
			cache_read_tokens INTEGER,
			cache_write_tokens INTEGER,
			cost REAL,
			latency REAL,
			upstream_latency REAL,
			status TEXT,
			accounting_status TEXT NOT NULL DEFAULT 'pending',
			stop_reason TEXT,
			error_details TEXT,
			number_of_retries INTEGER,
			fallback_index INTEGER,
			linked_message_id INTEGER,
			retry_message_id INTEGER,
			promoted_message_id INTEGER,
			needs_reconcile INTEGER NOT NULL DEFAULT 1,
			ingested_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_gateway_timestamp ON gateway_requests(timestamp);
		CREATE INDEX IF NOT EXISTS idx_gateway_route_timestamp ON gateway_requests(route, timestamp);
		CREATE INDEX IF NOT EXISTS idx_gateway_pending_reconcile
			ON gateway_requests(needs_reconcile, timestamp) WHERE linked_message_id IS NULL;
		CREATE INDEX IF NOT EXISTS idx_gateway_promoted_message ON gateway_requests(promoted_message_id);
		CREATE INDEX IF NOT EXISTS idx_gateway_unpromoted
			ON gateway_requests(timestamp) WHERE linked_message_id IS NULL AND promoted_message_id IS NULL;
		CREATE INDEX IF NOT EXISTS idx_gateway_session ON gateway_requests(session_id);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_gateway_linked_message
			ON gateway_requests(linked_message_id) WHERE linked_message_id IS NOT NULL;
		CREATE INDEX IF NOT EXISTS idx_gateway_retry_message ON gateway_requests(retry_message_id)
			WHERE retry_message_id IS NOT NULL;
		CREATE TABLE IF NOT EXISTS journaled_gateway_clients (
			client TEXT PRIMARY KEY
		) WITHOUT ROWID;
		CREATE TABLE IF NOT EXISTS native_zero_usage_pairs (
			gateway_source_id TEXT PRIMARY KEY,
			entry_id TEXT NOT NULL,
			entry_timestamp INTEGER NOT NULL,
			session_file TEXT NOT NULL,
			local_source TEXT NOT NULL,
			local_identity TEXT NOT NULL UNIQUE,
			scope_kind TEXT NOT NULL,
			scope_value TEXT NOT NULL,
			usage_source TEXT NOT NULL DEFAULT 'gateway',
			original_provider TEXT,
			original_model TEXT,
			original_route TEXT,
			original_raw_provider TEXT,
			original_raw_model TEXT,
			original_cost_input REAL NOT NULL,
			original_cost_output REAL NOT NULL,
			original_cost_cache_read REAL NOT NULL,
			original_cost_cache_write REAL NOT NULL,
			original_cost_total REAL NOT NULL,
			original_cost_no_cache_input REAL,
			original_cost_unpriced INTEGER NOT NULL,
			original_cost_provenance TEXT,
			original_pricing_reason TEXT,
			original_source_cost TEXT,
			original_pricing_usage TEXT,
			original_token_usage TEXT,
			original_tokens_known INTEGER NOT NULL,
			original_estimated INTEGER NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_native_zero_usage_local_entry
			ON native_zero_usage_pairs(entry_id, entry_timestamp) WHERE local_source = 'omp';
		CREATE INDEX IF NOT EXISTS idx_native_zero_usage_entry
			ON native_zero_usage_pairs(local_source, entry_id, entry_timestamp, session_file);
		CREATE TABLE IF NOT EXISTS source_sessions (
			session_file TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			agent TEXT NOT NULL,
			machine TEXT,
			parent_session_id TEXT,
			ingested_at INTEGER NOT NULL,
			source TEXT NOT NULL DEFAULT 'omp',
			origin TEXT NOT NULL DEFAULT 'transcript',
			host TEXT NOT NULL DEFAULT 'local',
			agent_name TEXT,
			title TEXT,
			cwd TEXT,
			git_root TEXT,
			git_remote TEXT,
			project_id TEXT,
			project_name TEXT,
			started_at INTEGER,
			ended_at INTEGER,
			metadata_json TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_source_sessions_id ON source_sessions(session_id, agent);
		-- Reconciliation's duplicate-origin check self-joins by origin; this keeps it an indexed lookup.
		CREATE INDEX IF NOT EXISTS idx_source_sessions_origin_session ON source_sessions(origin, session_id);
		CREATE TABLE IF NOT EXISTS source_session_scopes (
			session_file TEXT NOT NULL,
			scope TEXT NOT NULL,
			PRIMARY KEY(session_file, scope)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_source_scopes_scope ON source_session_scopes(scope, session_file);
		CREATE TRIGGER IF NOT EXISTS source_reconcile_scope AFTER INSERT ON source_session_scopes BEGIN
			UPDATE gateway_requests SET needs_reconcile = 1 WHERE session_id = NEW.scope AND linked_message_id IS NULL;
		END;
		CREATE TRIGGER IF NOT EXISTS source_reconcile_gateway_unlink
		AFTER UPDATE OF linked_message_id ON gateway_requests
		WHEN OLD.linked_message_id IS NOT NULL AND NEW.linked_message_id IS NULL BEGIN
			UPDATE gateway_requests SET accounting_status = CASE
				WHEN promoted_message_id IS NOT NULL THEN 'gateway' ELSE 'pending' END
			WHERE source_id = NEW.source_id;
			UPDATE gateway_requests SET needs_reconcile = 1
			WHERE linked_message_id IS NULL
				AND timestamp BETWEEN MIN(OLD.timestamp, NEW.timestamp) - 900000
					AND MAX(OLD.timestamp, NEW.timestamp) + 900000;
		END;
		CREATE TRIGGER IF NOT EXISTS source_reconcile_insert AFTER INSERT ON messages
		WHEN NEW.source <> 'gateway' BEGIN
			UPDATE gateway_requests SET needs_reconcile = 1
			WHERE timestamp BETWEEN NEW.timestamp - 900000 AND NEW.timestamp + 900000;
		END;
		CREATE TRIGGER IF NOT EXISTS source_reconcile_delete AFTER DELETE ON messages BEGIN
			UPDATE gateway_requests SET linked_message_id = NULL, needs_reconcile = 1
			WHERE linked_message_id = OLD.id;
			UPDATE gateway_requests SET promoted_message_id = NULL, accounting_status = 'pending', needs_reconcile = 1
			WHERE promoted_message_id = OLD.id;
		END;
		CREATE TRIGGER IF NOT EXISTS source_reconcile_retry_delete AFTER DELETE ON messages BEGIN
			UPDATE gateway_requests SET retry_message_id = NULL, accounting_status = 'pending', needs_reconcile = 1
			WHERE retry_message_id = OLD.id;
		END;
		CREATE TABLE IF NOT EXISTS source_ingests (
			source TEXT PRIMARY KEY,
			ingested_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS source_file_offsets (
			path TEXT PRIMARY KEY,
			offset INTEGER NOT NULL,
			dev INTEGER NOT NULL,
			ino INTEGER NOT NULL,
			mtime_ms REAL NOT NULL,
			size INTEGER NOT NULL,
			checkpoint TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS source_snapshot_files (
			path TEXT PRIMARY KEY,
			directory TEXT NOT NULL,
			generation INTEGER NOT NULL,
			committed_generation INTEGER NOT NULL DEFAULT 0,
			complete INTEGER NOT NULL DEFAULT 0,
			sha256 TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_source_snapshot_directory ON source_snapshot_files(directory, path);
		CREATE TABLE IF NOT EXISTS source_file_memberships (
			path TEXT NOT NULL,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			generation INTEGER NOT NULL,
			PRIMARY KEY(path, session_file, entry_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_source_membership_message
			ON source_file_memberships(session_file, entry_id);
		CREATE TABLE IF NOT EXISTS source_snapshot_roots (
			directory TEXT PRIMARY KEY,
			manifest TEXT,
			guarded INTEGER NOT NULL DEFAULT 0,
			initialized INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE IF NOT EXISTS source_external_records (
			path TEXT NOT NULL,
			session_file TEXT NOT NULL,
			kind TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			generation INTEGER NOT NULL,
			row_json TEXT NOT NULL,
			PRIMARY KEY(path, session_file, kind, entry_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_external_records_session ON source_external_records(session_file, kind, entry_id);
		CREATE TABLE IF NOT EXISTS source_session_owners (
			session_id TEXT PRIMARY KEY,
			session_file TEXT NOT NULL
		) WITHOUT ROWID;
		CREATE TABLE IF NOT EXISTS source_local_headers (
			session_file TEXT PRIMARY KEY,
			mtime_ms REAL NOT NULL
		) WITHOUT ROWID;
		CREATE TABLE IF NOT EXISTS source_host_aliases (
			alias TEXT NOT NULL, host TEXT NOT NULL, PRIMARY KEY(alias, host)
		) WITHOUT ROWID;
		CREATE TABLE IF NOT EXISTS source_metadata_revision (
			singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL
		);
	`);
	if (!database.query("SELECT 1 FROM source_metadata_revision WHERE singleton = 1").get()) {
		database.run("INSERT OR IGNORE INTO source_metadata_revision VALUES (1, 0)");
	}
	const sessionColumns = new Set(
		(database.query("PRAGMA table_info(source_sessions)").all() as { name: string }[]).map(column => column.name),
	);
	for (const [name, definition] of [
		["source", "TEXT NOT NULL DEFAULT 'omp'"],
		["origin", "TEXT NOT NULL DEFAULT 'transcript'"],
		["host", "TEXT NOT NULL DEFAULT 'local'"],
		["agent_name", "TEXT"],
		["title", "TEXT"],
		["cwd", "TEXT"],
		["git_root", "TEXT"],
		["git_remote", "TEXT"],
		["project_id", "TEXT"],
		["project_name", "TEXT"],
		["started_at", "INTEGER"],
		["ended_at", "INTEGER"],
		["metadata_json", "TEXT"],
	] as const) {
		if (!sessionColumns.has(name)) database.run(`ALTER TABLE source_sessions ADD COLUMN ${name} ${definition}`);
	}
	const toolColumns = database.query("PRAGMA table_info(tool_calls)").all() as { name: string }[];
	if (toolColumns.length > 0 && !toolColumns.some(column => column.name === "duration_ms")) {
		database.run("ALTER TABLE tool_calls ADD COLUMN duration_ms REAL");
	}
	for (const table of ["source_sessions", ...(toolColumns.length ? ["tool_calls"] : [])]) {
		for (const event of ["INSERT", "UPDATE", "DELETE"]) {
			database.run(`CREATE TRIGGER IF NOT EXISTS source_metadata_${table}_${event}
				AFTER ${event} ON ${table} BEGIN UPDATE source_metadata_revision SET version = version + 1 WHERE singleton = 1; END`);
		}
	}
	database.run(`CREATE TRIGGER IF NOT EXISTS source_metadata_message_identity
		AFTER UPDATE OF gateway_request_id, gateway_request_ids, model_selector ON messages
		WHEN OLD.gateway_request_id IS NOT NEW.gateway_request_id
			OR OLD.gateway_request_ids IS NOT NEW.gateway_request_ids OR OLD.model_selector IS NOT NEW.model_selector
		BEGIN UPDATE source_metadata_revision SET version = version + 1 WHERE singleton = 1; END`);
	// Checked before writing, here and below: an open of a migrated database takes no write lock.
	const legacyAgentsview = `FROM source_sessions WHERE session_file LIKE 'agentsview:%' AND origin = 'transcript'`;
	if (database.query(`SELECT 1 ${legacyAgentsview} LIMIT 1`).get()) {
		database.run(`UPDATE source_sessions SET source = 'agentsview', origin = 'agentsview',
			agent_name = COALESCE(agent_name, agent),
			host = CASE WHEN machine = 'Mac' THEN 'mac' ELSE COALESCE(NULLIF(LOWER(machine), ''), 'unknown') END
			WHERE session_file LIKE 'agentsview:%' AND origin = 'transcript'`);
	}
	// Gateway outcome metadata alone cannot change ownership. Ledger/identity
	// assignments still invalidate links, preserving true reingestion semantics.
	database.transaction(() => {
		const key = "source_reconcile_identity_updates_v1";
		const pricingKey = "source_reconcile_pricing_identity_v1";
		const correlationKey = "source_reconcile_correlation_v1";
		const settled =
			database.query("SELECT 1 FROM meta WHERE key = ?").get(key) &&
			database.query("SELECT 1 FROM meta WHERE key = ?").get(pricingKey) &&
			database.query("SELECT 1 FROM meta WHERE key = ?").get(correlationKey);
		if (
			settled &&
			database.query("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'source_reconcile_update'").get()
		)
			return;
		if (!settled) {
			database.run("DROP TRIGGER IF EXISTS source_reconcile_update");
		}
		const matchingColumns = [
			"source",
			"session_file",
			"entry_id",
			"model",
			"provider",
			"api",
			"timestamp",
			"stop_reason",
			"error_message",
			"input_tokens",
			"output_tokens",
			"cache_read_tokens",
			"cache_write_tokens",
			"total_tokens",
			"premium_requests",
			"cost_input",
			"cost_output",
			"cost_cache_read",
			"cost_cache_write",
			"cost_total",
			"cost_no_cache_input",
			"cost_unpriced",
			"source_cost",
			"pricing_usage",
			"is_model_usage",
			"tokens_from_gateway",
			"tokens_known",
			"estimated",
			"gateway_request_id",
			"gateway_request_ids",
		];
		database.run(`CREATE TRIGGER IF NOT EXISTS source_reconcile_update
			AFTER UPDATE OF ${matchingColumns.join(", ")} ON messages
			WHEN NEW.source <> 'gateway' BEGIN
				UPDATE gateway_requests SET linked_message_id = NULL, needs_reconcile = 1
				WHERE linked_message_id = NEW.id;
				UPDATE gateway_requests SET needs_reconcile = 1
				WHERE timestamp BETWEEN MIN(OLD.timestamp, NEW.timestamp) - 900000
					AND MAX(OLD.timestamp, NEW.timestamp) + 900000;
			END`);
		database.query("INSERT OR IGNORE INTO meta (key, value) VALUES (?, 'complete')").run(key);
		database.query("INSERT OR IGNORE INTO meta (key, value) VALUES (?, 'complete')").run(pricingKey);
		database.query("INSERT OR IGNORE INTO meta (key, value) VALUES (?, 'complete')").run(correlationKey);
	})();
	// Reclassify the pre-safeguard history once, including settled promotions and suppressed rows.
	database.transaction(() => {
		const key = "gateway_request_classes_v2";
		if (database.query("SELECT 1 FROM meta WHERE key = ?").get(key)) return;
		const update = database.query(`UPDATE gateway_requests SET request_class = ?,
			linked_message_id = CASE WHEN (request_class = 'native-judge') <> (? = 'native-judge')
				THEN NULL ELSE linked_message_id END,
			accounting_status = CASE WHEN (request_class = 'native-judge') <> (? = 'native-judge')
				AND linked_message_id IS NOT NULL
				THEN 'pending' ELSE accounting_status END,
			needs_reconcile = CASE WHEN linked_message_id IS NULL OR request_class <> ?
				THEN 1 ELSE needs_reconcile END WHERE source_id = ?`);
		for (const request of database
			.query<GatewayRequestMetadata & { source_id: string }, []>(
				"SELECT source_id, object_type, provider, model, app, user_agent FROM gateway_requests",
			)
			.iterate()) {
			const requestClass = classifyGatewayRequest(request);
			update.run(requestClass, requestClass, requestClass, requestClass, request.source_id);
		}
		database.query("INSERT INTO meta (key, value) VALUES (?, 'complete')").run(key);
	})();
	// Native producers are not their requested selectors; reconsider legacy model-keyed links.
	database.transaction(() => {
		const key = "native_gateway_request_identity_v2";
		if (database.query("SELECT 1 FROM meta WHERE key = ?").get(key)) return;
		database.run(`UPDATE gateway_requests SET linked_message_id = NULL, needs_reconcile = 1,
			accounting_status = CASE WHEN promoted_message_id IS NULL THEN 'pending' ELSE 'gateway' END
			WHERE request_class = 'native-judge'`);
		database.query("INSERT INTO meta (key, value) VALUES (?, 'complete')").run(key);
	})();
	// Replay external cursors once to recover corrected metadata and missing-cost markers.
	// Transcript cursors and canonical rows stay intact until a complete source is available.
	database.transaction(() => {
		const key = "external_source_corrections_v1";
		const pricingKey = "external_source_sessions_v1";
		if (
			database.query("SELECT 1 FROM meta WHERE key = ?").get(key) &&
			database.query("SELECT 1 FROM meta WHERE key = ?").get(pricingKey)
		) {
			return;
		}
		const enrollRoot = database.query("INSERT OR IGNORE INTO source_snapshot_roots (directory) VALUES (?)");
		for (const file of database.query<{ path: string }, []>("SELECT path FROM source_file_offsets").iterate()) {
			const directory = path.resolve(path.dirname(file.path));
			if (path.basename(directory) === "agentsview") enrollRoot.run(directory);
		}
		database.run("DELETE FROM source_file_offsets");
		// Replay through the existing reconciliation path without invalidating
		// the persisted file identity or replacing stable request rows.
		database.query("INSERT OR IGNORE INTO meta (key, value) VALUES ('session_reconciliation', 'pending')").run();
		const activeStatuses = Object.keys(GATEWAY_IN_PROGRESS_STATUSES)
			.map(status => `'${status}'`)
			.join(",");
		database.run(`UPDATE gateway_requests SET needs_reconcile = 1,
			linked_message_id = CASE WHEN LOWER(TRIM(status)) IN (${activeStatuses}) THEN NULL ELSE linked_message_id END`);
		database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, 'complete')").run(key);
		database.query("INSERT OR IGNORE INTO meta (key, value) VALUES (?, 'complete')").run(pricingKey);
	})();
	// Reconcile settled promotions created before cancellation/timeout outcome normalization.
	database.transaction(() => {
		const key = "gateway_promoted_outcomes_v1";
		if (database.query("SELECT 1 FROM meta WHERE key = ?").get(key)) return;
		database.run(`UPDATE gateway_requests SET needs_reconcile = 1
			WHERE linked_message_id IS NULL AND retry_message_id IS NULL AND promoted_message_id IS NOT NULL
				AND EXISTS (SELECT 1 FROM messages m WHERE m.id = gateway_requests.promoted_message_id
					AND m.source = 'gateway' AND m.stop_reason IS NOT CASE
						WHEN LOWER(TRIM(gateway_requests.status)) IN ('cancelled','canceled','aborted') THEN 'aborted'
						WHEN LOWER(TRIM(gateway_requests.status)) IN ('error','timeout','timed_out') THEN 'error'
						ELSE m.stop_reason END)`);
		database.query("INSERT INTO meta (key, value) VALUES (?, 'complete')").run(key);
	})();
}

export function normalizedSessionId(id: string): string {
	const normalized = id.startsWith("omp:") ? id.slice(4) : id;
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(normalized)
		? normalized.toLowerCase()
		: normalized;
}

export type SessionOrigin = "transcript" | "ledger" | "agentsview" | "supervisor" | "gateway";

export interface SourceSessionMetadata {
	source?: "omp" | "agentsview" | "gateway";
	origin?: SessionOrigin;
	host?: string | null;
	agent?: string | null;
	machine?: string | null;
	parentSessionId?: string | null;
	title?: string | null;
	cwd?: string | null;
	gitRoot?: string | null;
	gitRemote?: string | null;
	project?: string | null;
	filePath?: string | null;
	startedAt?: number | null;
	endedAt?: number | null;
	metadata?: Record<string, unknown> | null;
	ingestedAt?: number;
}

/** Raw names remain available in metadata; only factual aliases collapse hosts. */
export function canonicalHost(value: string | null | undefined, database?: Database): string {
	const host = value?.trim().toLowerCase();
	if (host && database) {
		const alias = database
			.query<{ host: string; count: number }, [string]>(
				"SELECT MIN(host) AS host, COUNT(DISTINCT host) AS count FROM source_host_aliases WHERE alias = ?",
			)
			.get(host);
		if (alias?.count === 1) return alias.host;
	}
	return host || "unknown";
}

export const SESSION_PRECEDENCE_SQL =
	"CASE origin WHEN 'transcript' THEN 0 WHEN 'ledger' THEN 1 WHEN 'agentsview' THEN 2 WHEN 'supervisor' THEN 3 ELSE 4 END";

export function sourceSessionWinner(database: Database, sessionId: string): string | null {
	return (
		database
			.query<{ session_file: string }, [string]>(`SELECT session_file FROM source_sessions
		WHERE session_id = ? ORDER BY ${SESSION_PRECEDENCE_SQL}, session_file LIMIT 1`)
			.get(normalizedSessionId(sessionId))?.session_file ?? null
	);
}

/** Register identity independently from usage, including empty sessions. */
export function upsertSourceSession(
	database: Database,
	sessionFile: string,
	sessionId: string,
	input: SourceSessionMetadata = {},
	scopes: readonly string[] = [],
): void {
	const origin = input.origin ?? "transcript";
	const source = input.source ?? (origin === "agentsview" ? "agentsview" : origin === "gateway" ? "gateway" : "omp");
	const producer = input.metadata?.producer_hostname;
	if (origin === "ledger" && typeof producer === "string" && producer.trim() && input.host) {
		database
			.query("INSERT OR IGNORE INTO source_host_aliases (alias, host) VALUES (?, ?)")
			.run(producer.trim().toLowerCase(), canonicalHost(input.host));
	}
	const existing = database
		.query<
			{
				cwd: string | null;
				git_root: string | null;
				git_remote: string | null;
				host: string;
				agent_name: string | null;
				metadata_json: string | null;
			},
			[string]
		>("SELECT cwd, git_root, git_remote, host, agent_name, metadata_json FROM source_sessions WHERE session_file = ?")
		.get(sessionFile);
	const suppliedHost = canonicalHost(
		input.host ?? (origin === "transcript" ? hostname() : input.machine),
		origin === "supervisor" ? undefined : database,
	);
	const host = suppliedHost === "unknown" && origin !== "supervisor" ? (existing?.host ?? suppliedHost) : suppliedHost;
	const project = canonicalProject({
		host,
		cwd: input.cwd ?? (origin === "supervisor" ? null : existing?.cwd),
		gitRoot: input.gitRoot ?? (origin === "supervisor" ? null : existing?.git_root),
		gitRemote: input.gitRemote ?? (origin === "supervisor" ? null : existing?.git_remote),
		project: input.project,
		filePath: input.filePath,
	});
	if (project.id === null && origin === "gateway" && input.project?.trim()) {
		project.id = `inference:${input.project.trim()}`;
		project.name = null;
	}
	const metadata =
		origin === "supervisor"
			? JSON.stringify(input.metadata ?? {})
			: input.metadata && Object.keys(input.metadata).length
				? JSON.stringify({
						...(existing?.metadata_json ? JSON.parse(existing.metadata_json) : {}),
						...input.metadata,
					})
				: null;
	const fields = [
		"session_id",
		"agent",
		"machine",
		"parent_session_id",
		"source",
		"origin",
		"host",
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
	];
	const values = [
		normalizedSessionId(sessionId),
		source === "omp" ? "omp" : (input.agent ?? existing?.agent_name ?? source),
		input.machine ?? null,
		input.parentSessionId ? normalizedSessionId(input.parentSessionId) : null,
		source,
		origin,
		host,
		input.agent ?? existing?.agent_name ?? null,
		input.title?.slice(0, 200) || null,
		project.cwd,
		project.gitRoot,
		project.gitRemote,
		project.id,
		project.name,
		input.startedAt ?? null,
		input.endedAt ?? null,
		metadata,
	];
	database
		.query(`INSERT INTO source_sessions (session_file, ${fields.join(",")}, ingested_at)
		VALUES (?, ${fields.map(() => "?").join(",")}, ?)
		ON CONFLICT(session_file) DO UPDATE SET ${fields
			.map(field =>
				origin === "supervisor"
					? `${field}=excluded.${field}`
					: `${field}=COALESCE(excluded.${field}, source_sessions.${field})`,
			)
			.join(",")}
		WHERE ${fields
			.map(field =>
				origin === "supervisor"
					? `source_sessions.${field} IS NOT excluded.${field}`
					: `excluded.${field} IS NOT NULL AND source_sessions.${field} IS NOT excluded.${field}`,
			)
			.join(" OR ")}`)
		.run(sessionFile, ...values, input.ingestedAt ?? Date.now());
	if (origin === "supervisor") {
		database
			.query("DELETE FROM source_session_scopes WHERE session_file = ? AND scope NOT IN (?, ?)")
			.run(
				sessionFile,
				normalizedSessionId(sessionId),
				input.parentSessionId ? normalizedSessionId(input.parentSessionId) : "",
			);
	}
	const insert = database.query("INSERT OR IGNORE INTO source_session_scopes (session_file, scope) VALUES (?, ?)");
	for (const scope of new Set([sessionId, input.parentSessionId, ...scopes])) {
		if (scope) insert.run(sessionFile, normalizedSessionId(scope));
	}
}

/** Register the real header UUID, plus provider-bound subagent aliases when available. */
export function registerLocalSession(
	database: Database,
	sessionFile: string,
	sessionId: string,
	scopes: readonly string[] = [],
	metadata: SourceSessionMetadata = {},
): void {
	const known = database
		.query<{ host: string }, [string, string]>(`SELECT host FROM source_sessions WHERE session_id = ?
		AND origin IN ('transcript', 'ledger') ORDER BY CASE WHEN session_file = ? THEN 0
			WHEN origin = 'transcript' THEN 1 ELSE 2 END, session_file LIMIT 1`)
		.get(normalizedSessionId(sessionId), sessionFile);
	upsertSourceSession(
		database,
		sessionFile,
		sessionId,
		{
			...metadata,
			source: "omp",
			origin: "transcript",
			host: metadata.host ?? known?.host ?? canonicalHost(hostname(), database),
		},
		scopes,
	);
}
