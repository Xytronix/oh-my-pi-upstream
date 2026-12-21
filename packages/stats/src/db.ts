import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import type { ServiceTier, StopReason, Usage } from "@oh-my-pi/pi-ai";
import { $envpos, getConfigRootDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { ChunkedInsert } from "./chunked-insert";
import { classifyAgentType, type ParseSessionResult, readResetFork, type SessionParserState } from "./parser";
import { requestPricingFingerprint, resolveRequestPricing } from "./pricing";
import { ensureRollupSchema, getDailyActivityFromRollup } from "./rollup";
import { sourcePredicate } from "./sources/filter";
import {
	gatewayRequestIds,
	gatewaySourceCost,
	parseSourceCost,
	REQUEST_PRICING_COLUMNS,
	requestPricingValues,
	requestTokenLegs,
	serializePricingUsage,
	serializeSourceCost,
} from "./sources/records";
import { ensureSourceSchema } from "./sources/schema";
import {
	mergeRanges,
	type SpotlightCallResultLink,
	type SpotlightCallRow,
	type SpotlightNeedRow,
	type SpotlightRequestRow,
	type SpotlightSessionRow,
	type SpotlightShapeRow,
} from "./spotlight-ingest";
import type {
	AgentType,
	DailyActivityPoint,
	FrustrationCounts,
	MessageStats,
	MessageStatsInput,
	SnapcompactCompactionStats,
	StatsSource,
	ToolApprovalStats,
	ToolCallStats,
	ToolResultLink,
	UserMessageLink,
	UserMessageStats,
} from "./types";

/** Unknown spend is explicit; serving-provider names never imply a missing price. */
export function unpricedRequestSql(prefix = ""): string {
	return `CASE WHEN ${prefix}cost_unpriced = 1 THEN 1 ELSE 0 END`;
}

interface RequestCostRow {
	id: number;
	source: StatsSource;
	provider: string;
	model: string;
	route: string;
	raw_provider: string | null;
	raw_model: string | null;
	timestamp: number;
	stop_reason: string;
	gateway_status: string | null;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	total_tokens: number;
	tokens_known: number;
	tokens_from_gateway: number;
	cost_input: number;
	cost_output: number;
	cost_cache_read: number;
	cost_cache_write: number;
	cost_total: number;
	cost_unpriced: number;
	cost_provenance: string | null;
	source_cost: string | null;
	pricing_usage: string | null;
}

interface GatewayCostRow {
	source_id: string;
	provider: string | null;
	model: string | null;
	route: string;
	raw_provider: string | null;
	raw_model: string | null;
	timestamp: number;
	object_type: string;
	status: string | null;
	stop_reason: string | null;
	prompt_tokens: number | null;
	completion_tokens: number | null;
	cache_read_tokens: number | null;
	cache_write_tokens: number | null;
	total_tokens: number | null;
	cost: number | null;
	cost_provenance: string | null;
	source_cost: string | null;
	linked_message_id: number | null;
	promoted_message_id: number | null;
	accounting_status: string;
	needs_reconcile: number;
}

let db: Database | null = null;

/** The open stats database, or null before {@link initDb}. Used by the rollup query layer. */
export function currentDb(): Database | null {
	return db;
}

const BACKFILL_COMPLETE = "complete";
const BACKFILL_PENDING = "pending";
const USER_MESSAGES_BACKFILL_KEY = "user_messages_v10";
// v2: replies are linked past the non-message entries (system-prompt digest,
// extension notices, side-model usage) the agent writes before them.
const USER_MESSAGE_LINKS_REPAIR_KEY = "user_message_links_v2";
// v2: the parser also records the served service tier per message, so a full
// re-parse fills `service_tier` and re-derives ultrafast premium counts that the
// v1 pass (priority only) left at zero.
const PRIORITY_PREMIUM_REQUESTS_BACKFILL_KEY = "premium_requests_priority_v2";
const AGENT_TYPE_BACKFILL_KEY = "agent_type_v1";
const FORK_DEDUPE_KEY = "fork_dedupe_v1";
// v2: tool-name sanitization at ingest (see `sanitizeToolName` in parser.ts)
// collapses provider-side garbage names; a full re-parse replaces the polluted
// rows already stored in existing databases.
// v3: reclassify synthetic non-executions so historical tool error rates are corrected.
const TOOL_CALLS_BACKFILL_KEY = "tool_calls_v3";
const TOOL_OUTCOMES_BACKFILL_KEY = "tool_execution_outcomes_v1";
// v2 retains original source charges and orchestration/cache-lifetime inputs
// independently from estimates. Replaying source files disambiguates legacy
// nonzero charges without deleting requests whose transcripts are unavailable.
const COST_REINGEST_BACKFILL_KEY = "messages_cost_reingest_v2";
// Keep the original missing-price replay sentinel for databases that have not
// yet recovered scheduled requests' timestamps.
const COST_UNPRICED_BACKFILL_KEY = "messages_cost_unpriced_v1";
// Journal kind cannot be inferred from zero counters or a native API: replay
// existing local files once, retaining canonical history until they are read.
const MODEL_USAGE_KIND_BACKFILL_KEY = "model_usage_kind_v1";
// The Spotlight tables are filled by the parser; transcripts ingested before
// they existed are re-parsed once. Only files modified since the experiment
// shipped can hold its entries, so older cursors stay put.
const SPOTLIGHT_BACKFILL_KEY = "spotlight_v1";
const SPOTLIGHT_SINCE_MS = Date.parse("2026-10-28T00:00:00Z");
// Experiment sessions parsed before `spotlight_calls.edits` existed are
// re-parsed once (only them: they are few) so recovery detection sees edits.
// (`v3`: a build that ran the `v2` pass may have had its sessions re-parsed
// again by an older build, which records no edits.)
const SPOTLIGHT_EDITS_BACKFILL_KEY = "spotlight_v3_edits";
// Experiment sessions parsed before results carried heat, kept runs, plain sizes
// and needed lines are re-parsed once (only them, never the whole history).
const SPOTLIGHT_NEEDS_BACKFILL_KEY = "spotlight_v4_needs";
// Experiment sessions parsed before calls carried argument tokens (the generic
// rerun rule for every tool beyond read and bash) are re-parsed once.
const SPOTLIGHT_ARG_TOKENS_BACKFILL_KEY = "spotlight_v5_arg_tokens";
// The experiment became a toggle: sessions are marked by `spotlight:session`
// (which older builds did not read) and legacy `spotlight:assignment` sessions
// count only with the arm that shipped. Every transcript that can hold
// Spotlight entries is re-parsed once by the new rules.
const SPOTLIGHT_TOGGLE_BACKFILL_KEY = "spotlight_v6_toggle";
// Results the judge ranked (`ranker: judge`), or that the `auto` ranker's fallback (the judge) reranked after Spotlight
// failed, carry `sp_reranked` and the judge's spend in `sp_cost`; experiment sessions parsed before are re-parsed once.
const SPOTLIGHT_RERANKED_BACKFILL_KEY = "spotlight_v8_reranked";
// Spotlight sessions once stored the raw transcript directory (`--work--pi--`) as their folder; rows written
// before the decoded label are relabeled once (INSERT OR IGNORE keeps the first row, so a re-parse would not).
const SPOTLIGHT_FOLDER_LABEL_BACKFILL_KEY = "spotlight_v9_folder_label";
/**
 * Meta key held while reconciliation or repricing may not have settled: each
 * sync holds it from its start and repricing that changes rows sets it anew.
 * Only a sync whose passes wrote nothing releases its own hold, so a crash, a
 * failure, or another process's reprice leaves it set and the next sync runs
 * both passes, as every sync once did. Any other writer of request, session
 * or gateway rows (a future one-time migration, say) must set it as well.
 */
const SYNC_PASSES_KEY = "sync_passes_pending";
/** Meta key with the {@link requestPricingFingerprint} of the last full reprice. */
const REQUEST_PRICING_FINGERPRINT_KEY = "request_pricing_fingerprint";
// Snapcompact compactions are filled by the parser; transcripts ingested before
// the table existed are re-parsed once. Compaction entries carry `method` and
// `tokensAfter` only since this date, so older cursors stay put.
const SNAPCOMPACT_COMPACTIONS_BACKFILL_KEY = "snapcompact_compactions_v1";
const SNAPCOMPACT_COMPACTIONS_SINCE_MS = Date.parse("2026-08-20T00:00:00Z");
// `messages.purpose` is filled by the parser from `model_usage` entries, which
// rows ingested before the column existed stored as anonymous assistant rows;
// their transcripts are re-parsed once, which also picks up the
// `duration`/`ttft` newer entries carry. Sessions journal `model_usage` only
// since this date, so older cursors stay put.
const MODEL_USAGE_PURPOSE_BACKFILL_KEY = "model_usage_purpose_v1";
const MODEL_USAGE_SINCE_MS = Date.parse("2026-08-31T00:00:00Z");
// Tool approval prompts are filled by the parser from `tool_approval_requested`
// and `tool_approval_resolved` custom entries; transcripts modified since
// approval recording shipped are re-parsed once so older cursors stay put.
const TOOL_APPROVALS_BACKFILL_KEY = "tool_approvals_v1";
const TOOL_APPROVALS_SINCE_MS = Date.parse("2026-11-01T00:00:00Z");
// A reset fork (`/tan`) now leaves the requests, prompts, tool calls, approvals and Spotlight rows of its
// copied prefix to its parent; a clone an older build synced before its parent still owns them. Re-parsing
// the reset forks and their parents from byte zero once hands them back (see `replayInheritedPrefixes`).
const INHERITED_PREFIX_REPLAY_KEY = "inherited_prefix_replay_v1";
/** Header reads {@link replayInheritedPrefixes} keeps in flight. */
const INHERITED_PREFIX_SCAN_FILES = 64;
function shouldResetBackfill(value: string | undefined): boolean {
	return value !== BACKFILL_COMPLETE && value !== BACKFILL_PENDING;
}
/** How long a stats DB statement waits on another connection's lock before failing with "database is locked". */
const BUSY_TIMEOUT_MS = 5000;
/**
 * Env var overriding {@link BUSY_TIMEOUT_MS} (positive milliseconds) for the
 * connections this module opens; for tests that hold the write lock. Read at
 * open time, so worker threads inherit it from the spawning process.
 */
export const STATS_BUSY_TIMEOUT_MS_ENV = "OMP_STATS_BUSY_TIMEOUT_MS";

function busyTimeoutPragma(): string {
	return `PRAGMA busy_timeout = ${$envpos(STATS_BUSY_TIMEOUT_MS_ENV, BUSY_TIMEOUT_MS)}`;
}

/**
 * Initialize the database and create tables.
 */
export async function initDb(): Promise<Database> {
	if (db) return db;

	// Ensure directory exists
	await fs.mkdir(getConfigRootDir(), { recursive: true });
	// Re-check after awaiting mkdir so a concurrent initDb() caller does not open and leak a second handle.
	if (db) return db;

	const database = new Database(getStatsDbPath());
	try {
		initializeStatsDatabase(database);
		db = database;
		return database;
	} catch (error) {
		database.close();
		throw error;
	}
}

function initializeStatsDatabase(database: Database): void {
	// Install the busy handler BEFORE any lock-taking statement. See
	// https://github.com/can1357/oh-my-pi/issues/2421.
	database.run(busyTimeoutPragma());
	database.run("PRAGMA journal_mode = WAL");
	// The database is a derived cache of the transcripts, so WAL's NORMAL sync
	// (fsync only at checkpoints) is safe: a crash can drop the newest batches,
	// which the next sync re-ingests from their unchanged cursors. Rarer, larger
	// checkpoints cut the F_FULLFSYNC stalls macOS pays per checkpoint. The
	// statement journal and temp b-tree every trigger-carrying insert opens stay
	// in memory instead of a temp file, and a 64 MiB page cache (default 8 MiB)
	// keeps more index pages of a multi-GB database resident between batches.
	database.run("PRAGMA synchronous = NORMAL");
	database.run("PRAGMA temp_store = MEMORY");
	database.run("PRAGMA cache_size = -65536");
	database.run("PRAGMA wal_autocheckpoint = 16384");

	// Whether `messages` predates this init — drives the one-time agent_type
	// backfill below, so it must be sampled before CREATE TABLE adds the table.
	const messagesTableExisted =
		database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get() !== undefined;

	// Create tables
	database.run(`
		CREATE TABLE IF NOT EXISTS messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			folder TEXT NOT NULL,
			model TEXT NOT NULL,
			provider TEXT NOT NULL,
			api TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			duration INTEGER,
			ttft INTEGER,
			stop_reason TEXT NOT NULL,
			error_message TEXT,
			input_tokens INTEGER NOT NULL,
			output_tokens INTEGER NOT NULL,
			cache_read_tokens INTEGER NOT NULL,
			cache_write_tokens INTEGER NOT NULL,
			total_tokens INTEGER NOT NULL,
			premium_requests REAL NOT NULL,
			aiu_nano REAL,
			cost_input REAL NOT NULL,
			cost_output REAL NOT NULL,
			cost_cache_read REAL NOT NULL,
			cost_cache_write REAL NOT NULL,
			cost_total REAL NOT NULL,
			cost_no_cache_input REAL,
			cost_unpriced INTEGER NOT NULL DEFAULT 0,
			agent_type TEXT NOT NULL DEFAULT 'main',
			service_tier TEXT,
			purpose TEXT,
			UNIQUE(session_file, entry_id)
		);

		-- Fork-guard identity lookups key on (entry_id, timestamp). Time-first
		-- keeps one transcript's rows in a few neighbouring leaves; entry-first
		-- scattered every insert, delete and lookup across the whole index. The
		-- composite also serves every timestamp range scan.
		DROP INDEX IF EXISTS idx_messages_timestamp;
		DROP INDEX IF EXISTS idx_messages_entry_timestamp;
		CREATE INDEX IF NOT EXISTS idx_messages_timestamp_entry ON messages(timestamp, entry_id);
		CREATE INDEX IF NOT EXISTS idx_messages_model ON messages(model);
		CREATE INDEX IF NOT EXISTS idx_messages_folder ON messages(folder);
		-- UNIQUE(session_file, entry_id) already indexes session_file lookups.
		DROP INDEX IF EXISTS idx_messages_session;
		CREATE INDEX IF NOT EXISTS idx_messages_timestamp_model_provider ON messages(timestamp, model, provider);
		CREATE INDEX IF NOT EXISTS idx_messages_timestamp_folder ON messages(timestamp, folder);
		CREATE INDEX IF NOT EXISTS idx_messages_stop_reason_timestamp ON messages(stop_reason, timestamp);

		CREATE TABLE IF NOT EXISTS file_offsets (
			session_file TEXT PRIMARY KEY,
			offset INTEGER NOT NULL,
			last_modified INTEGER NOT NULL,
			parser_state TEXT
		);

		CREATE TABLE IF NOT EXISTS user_messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			folder TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			model TEXT,
			provider TEXT,
			chars INTEGER NOT NULL,
			words INTEGER NOT NULL,
			yelling INTEGER NOT NULL,
			profanity INTEGER NOT NULL,
			anguish INTEGER NOT NULL,
			negation INTEGER NOT NULL DEFAULT 0,
			repetition INTEGER NOT NULL DEFAULT 0,
			blame INTEGER NOT NULL DEFAULT 0,
			prose TEXT NOT NULL DEFAULT '',
			prose_hash TEXT NOT NULL DEFAULT '',
			UNIQUE(session_file, entry_id)
		);

		DROP INDEX IF EXISTS idx_user_messages_timestamp;
		DROP INDEX IF EXISTS idx_user_messages_entry_timestamp;
		CREATE INDEX IF NOT EXISTS idx_user_messages_timestamp_entry ON user_messages(timestamp, entry_id);
		CREATE INDEX IF NOT EXISTS idx_user_messages_timestamp_model ON user_messages(timestamp, model, provider);

		-- Judge verdicts keyed by prose hash: identical messages share one verdict,
		-- and verdicts outlive user_messages re-parses. No backfill wipes this table.
		CREATE TABLE IF NOT EXISTS frustration_verdicts (
			prose_hash TEXT PRIMARY KEY,
			p_annoyed REAL NOT NULL,
			p_angry REAL NOT NULL,
			target TEXT NOT NULL,
			judge TEXT NOT NULL,
			judged_at INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS tool_calls (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			folder TEXT NOT NULL,
			tool_name TEXT NOT NULL,
			model TEXT NOT NULL,
			provider TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			agent_type TEXT NOT NULL DEFAULT 'main',
			calls_in_turn INTEGER NOT NULL DEFAULT 1,
			args_chars INTEGER NOT NULL DEFAULT 0,
			result_chars INTEGER,
			is_error INTEGER,
			UNIQUE(session_file, tool_call_id)
		);

		DROP INDEX IF EXISTS idx_tool_calls_timestamp;
		DROP INDEX IF EXISTS idx_tool_calls_entry_timestamp;
		CREATE INDEX IF NOT EXISTS idx_tool_calls_timestamp_entry ON tool_calls(timestamp, entry_id);
		CREATE INDEX IF NOT EXISTS idx_tool_calls_tool_timestamp ON tool_calls(tool_name, timestamp);
		-- Reconciliation looks up each tool turn by (session_file, entry_id); without this
		-- index every turn rescans its whole session file on every sync.
		CREATE INDEX IF NOT EXISTS idx_tool_calls_session_entry ON tool_calls(session_file, entry_id);

		CREATE TABLE IF NOT EXISTS meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);

		-- Spotlight experiment sessions: the first Spotlight marker of each transcript.
		CREATE TABLE IF NOT EXISTS spotlight_sessions (
			session_file TEXT PRIMARY KEY,
			folder TEXT NOT NULL,
			marked_at INTEGER NOT NULL,
			cwd TEXT,
			title TEXT
		) WITHOUT ROWID;

		-- One evaluated tool result: its spotlight:shape entry and its result's details.spotlight, upserted.
		CREATE TABLE IF NOT EXISTS spotlight_results (
			session_file TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			tool TEXT NOT NULL,
			in_chars INTEGER NOT NULL,
			out_chars INTEGER NOT NULL,
			in_tokens INTEGER NOT NULL,
			out_tokens INTEGER NOT NULL,
			steps TEXT NOT NULL,
			has_details INTEGER NOT NULL,
			holdout INTEGER NOT NULL DEFAULT 0,
			original_url TEXT,
			path TEXT,
			start_line INTEGER,
			lines INTEGER,
			hidden TEXT,
			hidden_lines INTEGER NOT NULL DEFAULT 0,
			artifacts TEXT,
			sp_calls INTEGER,
			sp_failures INTEGER,
			sp_failure_causes TEXT,
			sp_ms REAL,
			sp_cost REAL,
			sp_reranked INTEGER NOT NULL DEFAULT 0,
			shape_ms REAL,
			plain_chars INTEGER,
			plain_tokens INTEGER,
			capped_tokens INTEGER,
			score_free INTEGER NOT NULL DEFAULT 0,
			heat TEXT,
			kept TEXT,
			gated INTEGER NOT NULL DEFAULT 0,
			windows TEXT,
			PRIMARY KEY (session_file, tool_call_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_spotlight_results_call ON spotlight_results(tool_call_id);

		-- Every tool call of an experiment session from its marker on, in order.
		CREATE TABLE IF NOT EXISTS spotlight_calls (
			session_file TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			seq INTEGER NOT NULL,
			tool_name TEXT NOT NULL,
			calls_in_turn INTEGER NOT NULL,
			target TEXT NOT NULL,
			result_chars INTEGER,
			artifacts TEXT,
			edits TEXT,
			arg_tokens TEXT,
			PRIMARY KEY (session_file, tool_call_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_spotlight_calls_entry ON spotlight_calls(entry_id, timestamp);

		-- Main-loop requests of an experiment session (side requests journaled as model_usage excluded).
		CREATE TABLE IF NOT EXISTS spotlight_requests (
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			PRIMARY KEY (session_file, entry_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_spotlight_requests_entry ON spotlight_requests(entry_id, timestamp);

		-- Original lines (1-based positions) a shaped read's later calls needed; open while still collecting.
		CREATE TABLE IF NOT EXISTS spotlight_needs (
			session_file TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			file TEXT NOT NULL,
			open INTEGER NOT NULL,
			reread TEXT NOT NULL,
			edit TEXT NOT NULL,
			PRIMARY KEY (session_file, tool_call_id)
		) WITHOUT ROWID;

		-- Snapcompact compactions: the session's context estimate before and after each one.
		CREATE TABLE IF NOT EXISTS snapcompact_compactions (
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			folder TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			tokens_before INTEGER NOT NULL,
			tokens_after INTEGER NOT NULL,
			PRIMARY KEY (session_file, entry_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_snapcompact_compactions_entry ON snapcompact_compactions(entry_id, timestamp);

		-- Tool approval prompts and their resolutions, keyed by (session_file, tool_call_id).
		CREATE TABLE IF NOT EXISTS tool_approvals (
			session_file TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			parent_tool_call_id TEXT,
			folder TEXT NOT NULL,
			tool_name TEXT NOT NULL,
			approval_mode TEXT,
			requested_at INTEGER,
			request_reason TEXT,
			approved INTEGER,
			resolved_at INTEGER,
			resolve_reason TEXT,
			PRIMARY KEY (session_file, tool_call_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_tool_approvals_tool_requested ON tool_approvals(tool_name, requested_at);
		CREATE INDEX IF NOT EXISTS idx_tool_approvals_call ON tool_approvals(tool_call_id);
		CREATE INDEX IF NOT EXISTS idx_tool_approvals_requested ON tool_approvals(requested_at);
	`);

	const offsetColumns = database.query("PRAGMA table_info(file_offsets)").all() as { name: string }[];
	if (!offsetColumns.some(column => column.name === "parser_state")) {
		database.run("ALTER TABLE file_offsets ADD COLUMN parser_state TEXT");
	}
	dropSpotlightArms(database);
	// No result was held out before this column existed, so the default is exact for old rows.
	const spotlightResultColumns = database.query<{ name: string }, []>("PRAGMA table_info(spotlight_results)").all();
	if (!spotlightResultColumns.some(column => column.name === "holdout")) {
		database.run("ALTER TABLE spotlight_results ADD COLUMN holdout INTEGER NOT NULL DEFAULT 0");
	}
	// Filled for existing rows by the `spotlight_v4_needs` re-parse; until then plain sizes are estimated.
	for (const [column, type] of [
		["plain_chars", "INTEGER"],
		["plain_tokens", "INTEGER"],
		["capped_tokens", "INTEGER"],
		["score_free", "INTEGER NOT NULL DEFAULT 0"],
		["heat", "TEXT"],
		["kept", "TEXT"],
		// No read was gated before this existed: the default is exact.
		["gated", "INTEGER NOT NULL DEFAULT 0"],
		// Failed calls by cause (JSON); shape entries before pi journaled it leave it NULL.
		["sp_failure_causes", "TEXT"],
		// A `;`/`,` list read's windows (JSON); NULL for a single-window original, which the columns above describe.
		["windows", "TEXT"],
		// Filled for existing rows by the `spotlight_v8_reranked` re-parse.
		["sp_reranked", "INTEGER NOT NULL DEFAULT 0"],
	] as const) {
		if (!spotlightResultColumns.some(existing => existing.name === column)) {
			database.run(`ALTER TABLE spotlight_results ADD COLUMN ${column} ${type}`);
		}
	}
	// pi's read mark went with its former edit gate.
	if (spotlightResultColumns.some(column => column.name === "edit_likely")) {
		database.run("ALTER TABLE spotlight_results DROP COLUMN edit_likely");
	}
	const spotlightCallColumns = database.query<{ name: string }, []>("PRAGMA table_info(spotlight_calls)").all();
	if (!spotlightCallColumns.some(column => column.name === "edits")) {
		database.run("ALTER TABLE spotlight_calls ADD COLUMN edits TEXT");
	}
	// Filled for existing rows by the `spotlight_v5_arg_tokens` re-parse; until then no generic rerun is detected.
	if (!spotlightCallColumns.some(column => column.name === "arg_tokens")) {
		database.run("ALTER TABLE spotlight_calls ADD COLUMN arg_tokens TEXT");
	}
	const messageColumns = database.query("PRAGMA table_info(messages)").all() as { name: string }[];
	if (!messageColumns.some(column => column.name === "premium_requests")) {
		database.run("ALTER TABLE messages ADD COLUMN premium_requests REAL NOT NULL DEFAULT 0");
	}
	// Server-reported Copilot AI credits (nano-AIU). NULL means unknown, never zero.
	if (!messageColumns.some(column => column.name === "aiu_nano")) {
		database.run("ALTER TABLE messages ADD COLUMN aiu_nano REAL");
	}
	if (!messageColumns.some(column => column.name === "cost_no_cache_input")) {
		database.run("ALTER TABLE messages ADD COLUMN cost_no_cache_input REAL");
	}
	// Rows ingested before this column existed carry no served tier; a re-parse
	// fills them from the session's assistant messages.
	if (!messageColumns.some(column => column.name === "service_tier")) {
		database.run("ALTER TABLE messages ADD COLUMN service_tier TEXT");
	}
	// Rows ingested before this column existed default to 0 (not unpriced), so
	// their epoch-sentinel zeros read as free until a re-parse rewrites them.
	if (!messageColumns.some(column => column.name === "cost_unpriced")) {
		database.run("ALTER TABLE messages ADD COLUMN cost_unpriced INTEGER NOT NULL DEFAULT 0");
	}
	// Off-transcript model calls (`model_usage` entries) keep their raw purpose;
	// assistant messages stay NULL. Rows ingested before this column existed are
	// all NULL until the `model_usage_purpose_v1` re-parse below rewrites them.
	if (!messageColumns.some(column => column.name === "purpose")) {
		database.run("ALTER TABLE messages ADD COLUMN purpose TEXT");
	}
	// Token-usage-by-agent: each message is classified main / subagent / advisor
	// from its transcript path. A brand-new table gets the column from CREATE
	// TABLE and the parser labels rows at insert time; a pre-existing table gets
	// the column here (defaulting every prior row to 'main') and enrolls the
	// one-time path-based reclassification, gated by a meta sentinel.
	const hasAgentTypeColumn = messageColumns.some(column => column.name === "agent_type");
	if (!hasAgentTypeColumn) {
		database.run("ALTER TABLE messages ADD COLUMN agent_type TEXT NOT NULL DEFAULT 'main'");
	}
	// For any pre-existing table, enroll the backfill PENDING unless a prior run
	// already settled the sentinel — `OR IGNORE` leaves an existing
	// COMPLETE/PENDING value intact, so an ALTER that committed before its
	// sentinel write (process killed in between) still reclassifies on the next
	// init instead of silently leaving every row as the 'main' default. A
	// brand-new empty table has nothing to reclassify, so it settles COMPLETE.
	// Checked before writing: an open of a settled database takes no write lock.
	if (!database.query("SELECT 1 FROM meta WHERE key = ?").get(AGENT_TYPE_BACKFILL_KEY)) {
		database
			.query("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)")
			.run(AGENT_TYPE_BACKFILL_KEY, messagesTableExisted ? BACKFILL_PENDING : BACKFILL_COMPLETE);
	}
	database.run("CREATE INDEX IF NOT EXISTS idx_messages_timestamp_agent_type ON messages(timestamp, agent_type)");
	// Each behavior-metric bump invalidates previously-ingested rows. We detect
	// the stale schema by column name and drop the table; `IF NOT EXISTS` above
	// already produced the new schema, but we want a clean wipe + re-ingest.
	// `backfillUserMessages` then clears `file_offsets` so the next sync
	// re-parses every session under the current metric definitions.
	//   v1 -> v2: yelling sentences replace `caps_words`.
	//   v2 -> v3: `drama_runs` folded into a single `anguish` signal that
	//             also captures elongated interjections, `dude`, and dot runs,
	//             gated on a stripped prose-line budget.
	//   v3 -> v4: added `negation`, `repetition`, `blame` frustration signals
	//             plus profanity dictionary expansion + word-boundary fix.
	//   v4 -> v5: column `yelling_sentences` renamed to `yelling` to match
	//             the other single-word signal columns.
	//   v5 -> v6: dropped `git` from the profanity word list.
	//   v6 -> v7: dropped dot runs from `anguish`, technical-collision and
	//             opinion words from the profanity list; gated yelling on
	//             multi-word caps and bare `no` on interjection use.
	//   v7 -> v8: `no-op` compounds no longer count as negation; recovered
	//             measured false negatives: `:(` emoticons -> anguish,
	//             `why (would|did) you` -> blame, `makes no sense` -> negation.
	const userMessageColumns = database.query("PRAGMA table_info(user_messages)").all() as {
		name: string;
	}[];
	const hasStaleColumn =
		userMessageColumns.length > 0 &&
		(userMessageColumns.some(column => column.name === "caps_words") ||
			userMessageColumns.some(column => column.name === "drama_runs") ||
			userMessageColumns.some(column => column.name === "yelling_sentences"));
	const hasV4Columns = userMessageColumns.some(column => column.name === "negation");
	const hasOldUserMessages = userMessageColumns.length > 0;
	if (hasStaleColumn || (hasOldUserMessages && !hasV4Columns)) {
		database.run("DROP TABLE user_messages");
		database.run(`
			CREATE TABLE user_messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_file TEXT NOT NULL,
				entry_id TEXT NOT NULL,
				folder TEXT NOT NULL,
				timestamp INTEGER NOT NULL,
				model TEXT,
				provider TEXT,
				chars INTEGER NOT NULL,
				words INTEGER NOT NULL,
				yelling INTEGER NOT NULL,
				profanity INTEGER NOT NULL,
				anguish INTEGER NOT NULL,
				negation INTEGER NOT NULL DEFAULT 0,
				repetition INTEGER NOT NULL DEFAULT 0,
				blame INTEGER NOT NULL DEFAULT 0,
				prose TEXT NOT NULL DEFAULT '',
				prose_hash TEXT NOT NULL DEFAULT '',
				UNIQUE(session_file, entry_id)
			);
			CREATE INDEX IF NOT EXISTS idx_user_messages_timestamp_entry ON user_messages(timestamp, entry_id);
			CREATE INDEX IF NOT EXISTS idx_user_messages_timestamp_model ON user_messages(timestamp, model, provider);
		`);
	} else if (!userMessageColumns.some(column => column.name === "prose")) {
		// v9 judge prose: the backfill below clears the rows, so defaults are
		// only placeholders until the re-parse repopulates them.
		database.run("ALTER TABLE user_messages ADD COLUMN prose TEXT NOT NULL DEFAULT ''");
		database.run("ALTER TABLE user_messages ADD COLUMN prose_hash TEXT NOT NULL DEFAULT ''");
	}
	database.run("CREATE INDEX IF NOT EXISTS idx_user_messages_prose_hash ON user_messages(prose_hash)");
	ensureSourceSchema(database);
	backfillUserMessages(database);
	backfillToolCalls(database);
	backfillToolOutcomes(database);
	backfillReingestCosts(database);
	backfillUnpricedCosts(database);
	backfillModelUsageKind(database);
	repairUserMessageLinks(database);
	backfillPriorityPremiumRequests(database);
	backfillAgentType(database);
	backfillForkDuplicates(database);
	reparseModifiedSince(database, SPOTLIGHT_BACKFILL_KEY, SPOTLIGHT_SINCE_MS);
	reparseSpotlightSessions(database, SPOTLIGHT_EDITS_BACKFILL_KEY);
	reparseSpotlightSessions(database, SPOTLIGHT_NEEDS_BACKFILL_KEY);
	reparseSpotlightSessions(database, SPOTLIGHT_ARG_TOKENS_BACKFILL_KEY);
	reparseModifiedSince(database, SPOTLIGHT_TOGGLE_BACKFILL_KEY, SPOTLIGHT_SINCE_MS);
	reparseSpotlightSessions(database, SPOTLIGHT_RERANKED_BACKFILL_KEY);
	backfillSpotlightFolderLabels(database);
	reparseModifiedSince(database, SNAPCOMPACT_COMPACTIONS_BACKFILL_KEY, SNAPCOMPACT_COMPACTIONS_SINCE_MS);
	reparseModifiedSince(database, MODEL_USAGE_PURPOSE_BACKFILL_KEY, MODEL_USAGE_SINCE_MS);
	reparseModifiedSince(database, TOOL_APPROVALS_BACKFILL_KEY, TOOL_APPROVALS_SINCE_MS);
	ensureRollupSchema(database);
}

/**
 * Bounds of one repricing transaction: it commits after this many rows or this
 * long, whichever comes first, then pauses before the next chunk. A full pass
 * over a multi-GB database takes about a minute; holding the write lock (and,
 * on a dashboard server, the event loop) for all of it made every other
 * process's write fail its busy timeout and every request wait for the pass.
 * The pause lets a waiting writer's busy handler (which polls every few to 100
 * ms) take the lock and a server answer its queued requests.
 */
const REPRICE_CHUNK_ROWS = 512;
const REPRICE_CHUNK_MS = 25;
const REPRICE_PAUSE_MS = 5;

/**
 * Feed every row `page` returns (keyset pages after the last key) to `price`,
 * one bounded immediate transaction per chunk, pausing between chunks.
 * `begin`/`end` run inside each chunk's transaction around its rows.
 */
async function inRepriceChunks<Row, Key>(
	database: Database,
	page: (after: Key | undefined, limit: number) => Row[],
	key: (row: Row) => Key,
	price: (row: Row) => void,
	hooks?: { begin(): void; end(): void },
): Promise<void> {
	let after: Key | undefined;
	while (true) {
		const done = database
			.transaction(() => {
				hooks?.begin();
				const rows = page(after, REPRICE_CHUNK_ROWS);
				const deadline = performance.now() + REPRICE_CHUNK_MS;
				let finished = rows.length < REPRICE_CHUNK_ROWS;
				for (const row of rows) {
					price(row);
					after = key(row);
					if (performance.now() >= deadline) {
						finished = false;
						break;
					}
				}
				hooks?.end();
				return finished;
			})
			.immediate();
		if (done) return;
		await Bun.sleep(REPRICE_PAUSE_MS);
	}
}

/**
 * Refresh identities and exact catalog estimates without ever promoting a prior
 * estimate into a source charge. NULL-provenance legacy rows conservatively keep
 * nonzero charges until the one-time source replay recovers their original cost.
 * Ordinary updates retain the dirty-hour rollup and reconciliation triggers.
 *
 * Leaves every stored request priced from the inputs its recorded
 * {@link requestPricingFingerprint} names. Pricing reads no clock and every
 * later request write comes from a sync, which runs this pass after writing,
 * so a sync that wrote no row under an unchanged fingerprint can skip it.
 * Changed rows are reconciliation inputs: they leave the sync passes unsettled.
 *
 * Commits in bounded chunks (see {@link REPRICE_CHUNK_ROWS}), so run it where
 * no other writer changes these rows between chunks: under the stats sync lock.
 * The fingerprint is stored only after the last chunk, so an interrupted pass
 * runs again in full on the next sync.
 */
export async function repriceRequestCosts(database: Database): Promise<number> {
	const fingerprint = requestPricingFingerprint();
	let changed = 0;
	const wireCosts = new Map<number, string | null>();
	const setMeta = database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	const count = (updated: unknown): void => {
		if (!updated) return;
		// Set inside the chunk that first changes a row, so a pass interrupted after
		// that commit still leaves the sync passes unsettled.
		if (changed === 0) setMeta.run(SYNC_PASSES_KEY, crypto.randomUUID());
		changed++;
	};
	const gatewayColumns = [
		"provider",
		"model",
		"route",
		"raw_provider",
		"raw_model",
		"cost",
		"cost_provenance",
		"pricing_reason",
		"source_cost",
	];
	const updateGateway = database.query<{ source_id: string }, (string | number | null)[]>(`UPDATE gateway_requests
		SET ${gatewayColumns.map(column => `${column} = ?`).join(", ")}
		WHERE source_id = ? AND (${gatewayColumns.map(column => `${column} IS NOT ?`).join(" OR ")})
		RETURNING source_id`);
	const firstGateway = database.query<GatewayCostRow, [number]>(
		"SELECT * FROM gateway_requests ORDER BY source_id LIMIT ?",
	);
	const nextGateway = database.query<GatewayCostRow, [string, number]>(
		"SELECT * FROM gateway_requests WHERE source_id > ? ORDER BY source_id LIMIT ?",
	);
	await inRepriceChunks<GatewayCostRow, string>(
		database,
		(after, limit) => (after === undefined ? firstGateway.all(limit) : nextGateway.all(after, limit)),
		row => row.source_id,
		row => {
			const sourceCost = gatewaySourceCost(row);
			if (row.linked_message_id !== null) wireCosts.set(row.linked_message_id, sourceCost);
			if (row.promoted_message_id !== null) wireCosts.set(row.promoted_message_id, sourceCost);
			const usage = requestTokenLegs({
				prompt: row.prompt_tokens,
				completion: row.completion_tokens,
				cacheRead: row.cache_read_tokens,
				cacheWrite: row.cache_write_tokens,
				total: row.total_tokens,
				objectType: row.object_type,
			});
			const pricing = resolveRequestPricing({
				provider: row.provider ?? "unknown",
				model: row.model ?? "unknown",
				source: "gateway",
				route: row.cost_provenance === null ? undefined : row.route,
				rawProvider: row.raw_provider ?? undefined,
				rawModel: row.raw_model ?? undefined,
				timestamp: row.timestamp,
				status: row.status,
				stopReason: row.stop_reason,
				tokensKnown: usage.known,
				usage: { ...usage, cost: parseSourceCost(sourceCost) },
			});
			const values = [
				pricing.provider,
				pricing.model,
				pricing.route,
				pricing.rawProvider,
				pricing.rawModel,
				pricing.unpriced ? null : pricing.cost.total,
				pricing.provenance,
				pricing.reason,
				sourceCost,
			];
			count(updateGateway.get(...values, row.source_id, ...values));
		},
	);

	const update = database.query<{ id: number }, (string | number | null)[]>(`UPDATE messages
		SET ${REQUEST_PRICING_COLUMNS.map(column => `${column} = ?`).join(", ")}
		WHERE id = ? AND (${REQUEST_PRICING_COLUMNS.map(column => `${column} IS NOT ?`).join(" OR ")})
		RETURNING id`);
	const messagePage = database.query<RequestCostRow, [number, number]>(
		"SELECT * FROM messages WHERE id > ? ORDER BY id LIMIT ?",
	);
	// Repricing changes no ownership evidence, but a repriced message fires the
	// reconciliation triggers that unlink and flag gateway rows. Within each chunk
	// a temporary trigger records a gateway row's ownership before its first such
	// change, and the chunk restores it; ordinary message updates still dirty the
	// rollups. The trigger exists only inside the chunk's transaction, so no other
	// write on this connection is ever captured.
	database.run(`CREATE TEMP TABLE IF NOT EXISTS reprice_ownership (
		source_id TEXT PRIMARY KEY, linked_message_id INTEGER, accounting_status TEXT, needs_reconcile INTEGER
	)`);
	await inRepriceChunks<RequestCostRow, number>(
		database,
		(after, limit) => messagePage.all(after ?? 0, limit),
		row => row.id,
		row => {
			let sourceCost = row.source_cost;
			if (sourceCost === null && (row.cost_provenance === null || row.cost_provenance === "source")) {
				const stored = {
					input: row.cost_input,
					output: row.cost_output,
					cacheRead: row.cost_cache_read,
					cacheWrite: row.cost_cache_write,
					total: row.cost_total,
				};
				const wire = row.source === "gateway" || row.tokens_from_gateway === 1;
				sourceCost = wire ? (wireCosts.get(row.id) ?? null) : null;
				if (
					sourceCost === null &&
					(row.cost_total !== 0 ||
						row.cost_input !== 0 ||
						row.cost_output !== 0 ||
						row.cost_cache_read !== 0 ||
						row.cost_cache_write !== 0 ||
						(!wire && row.cost_unpriced === 0))
				) {
					sourceCost = serializeSourceCost(stored);
				}
			}
			const extras = row.pricing_usage
				? (JSON.parse(row.pricing_usage) as Pick<Usage, "orchestration" | "cttl">)
				: {};
			const pricing = resolveRequestPricing({
				provider: row.provider,
				model: row.model,
				source: row.source,
				route: row.cost_provenance === null ? undefined : row.route,
				rawProvider: row.raw_provider ?? undefined,
				rawModel: row.raw_model ?? undefined,
				timestamp: row.timestamp,
				status: row.gateway_status,
				stopReason: row.stop_reason,
				tokensKnown: row.tokens_known !== 0,
				usage: {
					...extras,
					input: row.input_tokens,
					output: row.output_tokens,
					cacheRead: row.cache_read_tokens,
					cacheWrite: row.cache_write_tokens,
					totalTokens: row.total_tokens,
					cost: parseSourceCost(sourceCost),
				},
			});
			const values = requestPricingValues(pricing, sourceCost, row.pricing_usage);
			count(update.get(...values, row.id, ...values));
		},
		{
			begin: () =>
				database.run(`CREATE TEMP TRIGGER reprice_ownership_capture
					BEFORE UPDATE OF linked_message_id, accounting_status, needs_reconcile ON gateway_requests BEGIN
						INSERT INTO reprice_ownership (source_id, linked_message_id, accounting_status, needs_reconcile)
						SELECT OLD.source_id, OLD.linked_message_id, OLD.accounting_status, OLD.needs_reconcile
						WHERE OLD.source_id NOT IN (SELECT source_id FROM reprice_ownership);
					END`),
			end: () => {
				database.run("DROP TRIGGER temp.reprice_ownership_capture");
				database.run(`UPDATE gateway_requests SET linked_message_id = o.linked_message_id,
					accounting_status = o.accounting_status, needs_reconcile = o.needs_reconcile
					FROM temp.reprice_ownership o WHERE gateway_requests.source_id = o.source_id
						AND (gateway_requests.linked_message_id IS NOT o.linked_message_id
							OR gateway_requests.accounting_status IS NOT o.accounting_status
							OR gateway_requests.needs_reconcile IS NOT o.needs_reconcile)`);
				database.run("DELETE FROM temp.reprice_ownership");
			},
		},
	);
	const stored = database
		.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
		.get(REQUEST_PRICING_FINGERPRINT_KEY);
	if (stored?.value !== fingerprint) setMeta.run(REQUEST_PRICING_FINGERPRINT_KEY, fingerprint);
	return changed;
}

/**
 * Re-parse, once per key, the transcripts modified since `sinceMs` (the first
 * day they can hold the entries the key's rows come from) by dropping their
 * cursors; every older cursor stays, so this never triggers a full-history
 * re-parse. The next sync rebuilds those files from byte zero, replacing their
 * parser-filled rows. Keys: {@link SPOTLIGHT_BACKFILL_KEY} (the Spotlight
 * tables are new), {@link SPOTLIGHT_TOGGLE_BACKFILL_KEY} (the experiment became
 * a toggle), {@link SNAPCOMPACT_COMPACTIONS_BACKFILL_KEY} (the table is new),
 * {@link MODEL_USAGE_PURPOSE_BACKFILL_KEY} (`messages.purpose` is new).
 */
function reparseModifiedSince(database: Database, key: string, sinceMs: number): void {
	const row = database.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key);
	if (row?.value === BACKFILL_COMPLETE) return;
	database.transaction(() => {
		database.query("DELETE FROM file_offsets WHERE last_modified >= ?").run(sinceMs);
		database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, BACKFILL_COMPLETE);
	})();
}

/**
 * Hand each reset fork's copied prefix back to its parent once ({@link INHERITED_PREFIX_REPLAY_KEY}) by
 * dropping the cursors of the reset forks ({@link readResetFork}) and their parents: the sync rebuilds both
 * from byte zero, so a fork gives up every copied row and its parent takes them back when both land in
 * one batch. A parent ingested in an earlier batch is blocked by the fork's old rows, whose removal marks
 * a reconciliation replay; a full sync runs it before returning. Only the header line of any other
 * transcript is read, and nothing of it is re-parsed. Runs under the sync lock, before the sync reads cursors.
 */
export async function replayInheritedPrefixes(): Promise<void> {
	const database = db;
	if (!database) return;
	const row = database
		.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
		.get(INHERITED_PREFIX_REPLAY_KEY);
	if (row?.value === BACKFILL_COMPLETE) return;
	const files = database
		.query<{ session_file: string }, []>("SELECT session_file FROM file_offsets")
		.all()
		.map(offset => offset.session_file);
	const fileById = new Map<string, string>();
	const forks: { sessionFile: string; parentSession?: string }[] = [];
	for (let start = 0; start < files.length; start += INHERITED_PREFIX_SCAN_FILES) {
		const batch = files.slice(start, start + INHERITED_PREFIX_SCAN_FILES);
		const headers = await Promise.all(batch.map(readResetFork));
		headers.forEach((header, index) => {
			if (!header) return;
			if (header.id !== undefined) fileById.set(header.id, batch[index]);
			if (header.resetFork) forks.push({ sessionFile: batch[index], parentSession: header.parentSession });
		});
	}
	const dropCursor = database.query("DELETE FROM file_offsets WHERE session_file = ?");
	database.transaction(() => {
		for (const { sessionFile, parentSession } of forks) {
			dropCursor.run(sessionFile);
			// A fork names its parent by session id; a branch, by file.
			if (parentSession !== undefined) dropCursor.run(fileById.get(parentSession) ?? parentSession);
		}
		database
			.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
			.run(INHERITED_PREFIX_REPLAY_KEY, BACKFILL_COMPLETE);
	})();
}

/**
 * Drop the arm columns of a database written while sessions drew arms, once
 * (while `spotlight_sessions.arm` exists). Sessions of any arm but the one that shipped
 * were never shaped with the shipped algorithm: their Spotlight rows go now,
 * so the dashboard leaves them out before the {@link SPOTLIGHT_TOGGLE_BACKFILL_KEY}
 * re-parse (which also clears their parser state) runs.
 */
function dropSpotlightArms(database: Database): void {
	const columns = database.query<{ name: string }, []>("PRAGMA table_info(spotlight_sessions)").all();
	if (!columns.some(column => column.name === "arm")) return;
	database.transaction(() => {
		const legacy = "SELECT session_file FROM spotlight_sessions WHERE arm <> 'vylv5'";
		// `spotlight_sessions` (first in the list) goes last: the other deletes select through it.
		for (const table of SPOTLIGHT_TABLES.toReversed()) {
			database.run(`DELETE FROM ${table} WHERE session_file IN (${legacy})`);
		}
		for (const column of ["arm", "find_ranker", "source"]) {
			database.run(`ALTER TABLE spotlight_sessions DROP COLUMN ${column}`);
		}
		database.run("ALTER TABLE spotlight_sessions RENAME COLUMN assigned_at TO marked_at");
		database.run("ALTER TABLE spotlight_results DROP COLUMN arm");
		// The retired guard-rail comparison cached its history reference here.
		database.run("DELETE FROM meta WHERE key LIKE 'spotlight_guard_history:%'");
	})();
}

/**
 * Re-parse, once per key, every experiment session (the transcripts
 * `spotlight_sessions` names, never the whole history) by dropping their
 * cursors; the next sync rebuilds them from byte zero, replacing their
 * Spotlight rows. Keys: {@link SPOTLIGHT_EDITS_BACKFILL_KEY} (calls get
 * `edits`), {@link SPOTLIGHT_NEEDS_BACKFILL_KEY} (results get heat, kept runs,
 * plain sizes and the score-free flag, shaped reads needed lines),
 * {@link SPOTLIGHT_ARG_TOKENS_BACKFILL_KEY} (calls get argument tokens),
 * {@link SPOTLIGHT_RERANKED_BACKFILL_KEY} (results get the judge's rerank or ranking).
 */
function reparseSpotlightSessions(database: Database, key: string): void {
	const row = database.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key);
	if (row?.value === BACKFILL_COMPLETE) return;
	database.transaction(() => {
		database.run("DELETE FROM file_offsets WHERE session_file IN (SELECT session_file FROM spotlight_sessions)");
		database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, BACKFILL_COMPLETE);
	})();
}

/** Relabel Spotlight sessions stored with the raw transcript directory as their folder; see `sessionFolderLabel` in parser.ts. */
function backfillSpotlightFolderLabels(database: Database): void {
	const row = database
		.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
		.get(SPOTLIGHT_FOLDER_LABEL_BACKFILL_KEY);
	if (row?.value === BACKFILL_COMPLETE) return;
	database.transaction(() => {
		database.run("UPDATE spotlight_sessions SET folder = replace(folder, '--', '/') WHERE folder LIKE '%--%'");
		database
			.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
			.run(SPOTLIGHT_FOLDER_LABEL_BACKFILL_KEY, BACKFILL_COMPLETE);
	})();
}

/** Persisted transcript identity and parser cursor used to resume stats ingestion. */
export interface FileOffset {
	offset: number;
	lastModified: number;
	parserState?: SessionParserState;
}

interface FileOffsetRow {
	session_file: string;
	offset: number;
	last_modified: number;
	parser_state: string | null;
}

function decodeFileOffset(row: FileOffsetRow): FileOffset {
	let parserState: SessionParserState | undefined;
	if (row.parser_state) {
		try {
			const state: SessionParserState = JSON.parse(row.parser_state);
			if (state?.version === 1 && state.offset === row.offset) parserState = state;
		} catch {
			/* A missing cursor is reconstructed from the transcript. */
		}
	}
	return { offset: row.offset, lastModified: row.last_modified, parserState };
}

/** Read one persisted cursor for callers inspecting an individual transcript. */
export function getFileOffset(sessionFile: string): FileOffset | null {
	if (!db) return null;
	const row = db
		.query<FileOffsetRow, [string]>(
			"SELECT session_file, offset, last_modified, parser_state FROM file_offsets WHERE session_file = ?",
		)
		.get(sessionFile);
	return row ? decodeFileOffset(row) : null;
}

/** Read a bounded sync work set's cursors with one SQLite snapshot instead of one lookup per file. */
export function getFileOffsets(sessionFiles: string[]): Map<string, FileOffset> {
	const offsets = new Map<string, FileOffset>();
	if (!db || sessionFiles.length === 0) return offsets;
	const placeholders = sessionFiles.map(() => "?").join(",");
	const rows = db
		.query<FileOffsetRow, string[]>(
			`SELECT session_file, offset, last_modified, parser_state FROM file_offsets WHERE session_file IN (${placeholders})`,
		)
		.all(...sessionFiles);
	for (const row of rows) offsets.set(row.session_file, decodeFileOffset(row));
	return offsets;
}

/**
 * Update the stored offset for a session file.
 */
export function setFileOffset(
	sessionFile: string,
	offset: number,
	lastModified: number,
	parserState?: SessionParserState,
): void {
	if (!db) return;

	const stmt = db.query(`
		INSERT OR REPLACE INTO file_offsets (session_file, offset, last_modified, parser_state)
		VALUES (?, ?, ?, ?)
	`);
	stmt.run(sessionFile, offset, lastModified, parserState ? JSON.stringify(parserState) : null);
}

/**
 * Run `fn` atomically: inline when the caller already holds a transaction,
 * otherwise in a fresh one. Nesting `db.transaction` would open a savepoint,
 * which copies every page the batch touches into the statement journal; each
 * statement end then rewinds that ever-growing journal, so a long batch
 * degrades quadratically.
 */
function atomically<T>(database: Database, fn: () => T): T {
	return database.inTransaction ? fn() : database.transaction(fn)();
}

/** Parsed transcript queued by the sync loop for an atomic database batch. */
export interface ParsedSession {
	sessionFile: string;
	result: ParseSessionResult;
	rebuild: boolean;
	/** Recover missing rows from a full-history scan without rewriting unchanged records. */
	replay: boolean;
}

function* parsedRows<T>(
	results: ParseSessionResult[],
	select: (result: ParseSessionResult) => Iterable<T>,
): Generator<T> {
	for (const result of results) yield* select(result);
}

function isValidAiuNano(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Commit distinct transcripts' rows, reconciliation state, and cursors together; failure rolls back the batch.
 * `changes` counts stored rows inserted, updated or deleted (cursor bookkeeping excluded), so callers can
 * tell a batch that changed nothing.
 */
export function applySessionParseResults(sessions: ParsedSession[]): {
	processed: number;
	files: number;
	reconcile: boolean;
	changes: number;
} {
	if (!db) return { processed: 0, files: 0, reconcile: false, changes: 0 };
	const database = db;
	return database.transaction(() => {
		let processed = 0;
		let files = 0;
		let reconcile = false;
		let changes = 0;
		const writes: ParseSessionResult[] = [];
		for (const { sessionFile, result, rebuild, replay } of sessions) {
			const parserState = result.parserState;
			if (!parserState) continue;
			let rows = result;
			if (result.reset || rebuild || replay) {
				const messages = database
					.query<
						{
							entry_id: string;
							timestamp: number;
							gateway_request_id: string | null;
							gateway_request_ids: string | null;
							model_selector: string | null;
							tokens_known: number;
							tokens_from_gateway: number;
						},
						[string]
					>(
						`SELECT entry_id, timestamp, gateway_request_id, gateway_request_ids, model_selector,
							tokens_known, tokens_from_gateway FROM messages WHERE session_file = ?`,
					)
					.all(sessionFile);
				const users = database
					.query<{ entry_id: string; timestamp: number; model: string | null }, [string]>(
						"SELECT entry_id, timestamp, model FROM user_messages WHERE session_file = ?",
					)
					.all(sessionFile);
				const tools = database
					.query<
						{
							entry_id: string;
							timestamp: number;
							tool_call_id: string;
							result_chars: number | null;
							is_error: number | null;
						},
						[string]
					>(
						"SELECT entry_id, timestamp, tool_call_id, result_chars, is_error FROM tool_calls WHERE session_file = ?",
					)
					.all(sessionFile);
				const replace = result.reset || rebuild;
				if (replace) {
					// Only removed owners require another full replay, not an identity-only file replacement.
					if (!reconcile && (messages.length > 0 || users.length > 0 || tools.length > 0)) {
						const retainedMessages = new Set(
							result.stats.map(row => JSON.stringify([row.entryId, row.timestamp])),
						);
						const retainedUsers = new Set(
							result.userStats.map(row => JSON.stringify([row.entryId, row.timestamp])),
						);
						const retainedTools = new Set(
							result.toolCalls.map(row => JSON.stringify([row.entryId, row.timestamp, row.toolCallId])),
						);
						reconcile =
							messages.some(row => !retainedMessages.has(JSON.stringify([row.entry_id, row.timestamp]))) ||
							users.some(row => !retainedUsers.has(JSON.stringify([row.entry_id, row.timestamp]))) ||
							tools.some(
								row => !retainedTools.has(JSON.stringify([row.entry_id, row.timestamp, row.tool_call_id])),
							);
					}
				} else {
					// A reconciliation replay only needs missing rows and unfinished links. Keep stable request
					// IDs and avoid rewriting every table/index for transcripts whose contents did not change.
					const messageById = new Map(messages.map(row => [row.entry_id, row]));
					const userById = new Map(users.map(row => [row.entry_id, row]));
					const toolById = new Map(tools.map(row => [row.tool_call_id, row]));
					const absentMessages = new Set(messageById.keys());
					const absentUsers = new Set(userById.keys());
					const absentTools = new Set(toolById.keys());
					const refreshIdentity = database.query<{ id: number }, (string | number | null)[]>(`UPDATE messages
						SET gateway_request_id = ?, gateway_request_ids = ?, model_selector = ?,
							tokens_known = CASE WHEN tokens_from_gateway = 0 THEN ? ELSE tokens_known END
						WHERE session_file = ? AND entry_id = ? AND timestamp = ? RETURNING id`);
					const stats = result.stats.filter(row => {
						const stored = messageById.get(row.entryId);
						if (stored?.timestamp !== row.timestamp) return true;
						absentMessages.delete(row.entryId);
						const requestId = row.gatewayRequestId ?? stored.gateway_request_id;
						let requestIds = stored.gateway_request_ids;
						if (row.gatewayRequestIds?.length) {
							requestIds = JSON.stringify([
								...new Set([
									...gatewayRequestIds(requestIds ? JSON.parse(requestIds) : undefined),
									...row.gatewayRequestIds,
								]),
							]);
						}
						const selector = row.modelSelector ?? stored.model_selector;
						const known = row.tokensKnown === false ? 0 : 1;
						if (
							requestId !== stored.gateway_request_id ||
							requestIds !== stored.gateway_request_ids ||
							selector !== stored.model_selector ||
							(stored.tokens_from_gateway === 0 && known !== stored.tokens_known)
						) {
							if (
								refreshIdentity.get(
									requestId,
									requestIds,
									selector,
									known,
									sessionFile,
									row.entryId,
									row.timestamp,
								)
							)
								changes++;
						}
						return false;
					});
					const userStats = result.userStats.filter(row => {
						if (userById.get(row.entryId)?.timestamp !== row.timestamp) return true;
						absentUsers.delete(row.entryId);
						return false;
					});
					const toolCalls = result.toolCalls.filter(row => {
						const stored = toolById.get(row.toolCallId);
						if (stored?.entry_id !== row.entryId || stored.timestamp !== row.timestamp) return true;
						absentTools.delete(row.toolCallId);
						return false;
					});
					rows = {
						...result,
						stats,
						userStats,
						toolCalls,
						// A reused ID needs fresh linkage after its old identity is removed.
						userLinks: result.userLinks.filter(
							row => absentUsers.has(row.entryId) || userById.get(row.entryId)?.model == null,
						),
						toolResults: result.toolResults.filter(row => {
							const stored = toolById.get(row.toolCallId);
							return (
								absentTools.has(row.toolCallId) ||
								stored?.result_chars !== row.resultChars ||
								stored?.is_error !== Number(row.isError)
							);
						}),
					};
					// Repair stale owners without invalidating IDs of records still present in the transcript.
					if (absentMessages.size > 0 || absentUsers.size > 0 || absentTools.size > 0) {
						reconcile = true;
						for (const id of absentMessages) {
							changes += database
								.query("DELETE FROM messages WHERE session_file = ? AND entry_id = ?")
								.run(sessionFile, id).changes;
						}
						for (const id of absentUsers) {
							changes += database
								.query("DELETE FROM user_messages WHERE session_file = ? AND entry_id = ?")
								.run(sessionFile, id).changes;
						}
						for (const id of absentTools) {
							changes += database
								.query("DELETE FROM tool_calls WHERE session_file = ? AND tool_call_id = ?")
								.run(sessionFile, id).changes;
						}
					}
				}
				if (replace) {
					for (const table of SPOTLIGHT_TABLES) {
						changes += database.query(`DELETE FROM ${table} WHERE session_file = ?`).run(sessionFile).changes;
					}
					const parsedApprovalIds = new Set(result.toolApprovals.map(row => row.toolCallId));
					const storedApprovals = database
						.query<{ tool_call_id: string }, [string]>(
							"SELECT tool_call_id FROM tool_approvals WHERE session_file = ?",
						)
						.all(sessionFile);
					if (storedApprovals.some(row => !parsedApprovalIds.has(row.tool_call_id))) {
						reconcile = true;
					}
					if (storedApprovals.length > 0) {
						changes += database
							.query("DELETE FROM tool_approvals WHERE session_file = ?")
							.run(sessionFile).changes;
					}
				}
				// The parse covers the whole transcript: drop compactions it no longer holds or has
				// rewritten. A removed one may live on in a fork, which only another replay can credit.
				const parsedCompactions = new Map(result.snapcompactCompactions.map(row => [row.entryId, row]));
				const storedCompactions = database
					.query<{ entry_id: string; timestamp: number; tokens_before: number; tokens_after: number }, [string]>(
						"SELECT entry_id, timestamp, tokens_before, tokens_after FROM snapcompact_compactions WHERE session_file = ?",
					)
					.all(sessionFile);
				for (const stored of storedCompactions) {
					const parsed = parsedCompactions.get(stored.entry_id);
					if (parsed?.timestamp !== stored.timestamp) {
						reconcile = true;
					} else if (parsed.tokensBefore === stored.tokens_before && parsed.tokensAfter === stored.tokens_after) {
						continue;
					}
					changes += database
						.query("DELETE FROM snapcompact_compactions WHERE session_file = ? AND entry_id = ?")
						.run(sessionFile, stored.entry_id).changes;
				}
				if (replace) {
					if (messages.length > 0) {
						changes += database.query("DELETE FROM messages WHERE session_file = ?").run(sessionFile).changes;
					}
					if (users.length > 0) {
						changes += database
							.query("DELETE FROM user_messages WHERE session_file = ?")
							.run(sessionFile).changes;
					}
					if (tools.length > 0) {
						changes += database.query("DELETE FROM tool_calls WHERE session_file = ?").run(sessionFile).changes;
					}
				}
			}
			writes.push(rows);
			const count = rows.stats.length + rows.userStats.length;
			processed += count;
			if (count > 0) files++;
		}
		// Remove replaced rows before choosing new fork owners, then write each table once per batch.
		changes +=
			insertMessageStats(parsedRows(writes, result => result.stats)) +
			insertUserMessageStats(parsedRows(writes, result => result.userStats)) +
			updateUserMessageLinks(parsedRows(writes, result => result.userLinks)) +
			insertToolCalls(parsedRows(writes, result => result.toolCalls)) +
			updateToolResults(parsedRows(writes, result => result.toolResults)) +
			upsertToolApprovals(parsedRows(writes, result => result.toolApprovals)) +
			insertSnapcompactCompactions(parsedRows(writes, result => result.snapcompactCompactions)) +
			insertSpotlightSessions(parsedRows(writes, result => result.spotlight.sessions)) +
			updateSpotlightTitles(parsedRows(writes, result => result.spotlight.titles)) +
			upsertSpotlightShapes(parsedRows(writes, result => result.spotlight.shapes)) +
			insertSpotlightCalls(parsedRows(writes, result => result.spotlight.calls)) +
			updateSpotlightCallResults(parsedRows(writes, result => result.spotlight.callResults)) +
			insertSpotlightRequests(parsedRows(writes, result => result.spotlight.requests)) +
			upsertSpotlightNeeds(parsedRows(writes, result => result.spotlight.needs));
		for (const { sessionFile, result } of sessions) {
			if (result.parserState) {
				setFileOffset(sessionFile, result.newOffset, result.parserState.mtimeMs, result.parserState);
			}
		}
		if (reconcile) {
			database.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('session_reconciliation', 'pending')").run();
		}
		return { processed, files, reconcile, changes };
	})();
}

/**
 * SQLite `PRAGMA data_version` of the open connection, or null before
 * {@link initDb}. It moves only when another connection (another omp process)
 * commits, so a caller can detect foreign writes without scanning.
 */
export function getDataVersion(): number | null {
	if (!db) return null;
	return db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? null;
}

export function prepareSessionSync(): boolean {
	return Boolean(db?.query("SELECT 1 FROM meta WHERE key = 'session_reconciliation'").get());
}

export function completeSessionSync(reconcile: boolean): void {
	if (!reconcile) db?.query("DELETE FROM meta WHERE key = 'session_reconciliation'").run();
}

/** Whether pricing inputs changed since the last full {@link repriceRequestCosts}. */
export function requestPricingChanged(database: Database): boolean {
	const stored = database
		.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
		.get(REQUEST_PRICING_FINGERPRINT_KEY);
	return stored?.value !== requestPricingFingerprint();
}

/**
 * Hold {@link SYNC_PASSES_KEY} for one sync and report whether an earlier sync
 * or reprice left the passes unsettled. Reading and holding share one write
 * transaction, so a concurrent reprice's mark is either seen or outlives the
 * hold's release.
 */
export function holdSyncPasses(database: Database): { token: string; unsettled: boolean } {
	return database
		.transaction(() => {
			const unsettled = Boolean(database.query("SELECT 1 FROM meta WHERE key = ?").get(SYNC_PASSES_KEY));
			const token = crypto.randomUUID();
			database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(SYNC_PASSES_KEY, token);
			return { token, unsettled };
		})
		.immediate();
}

/** Release a hold whose sync ran no pass that wrote rows; a newer mark stays set. */
export function releaseSyncPasses(database: Database, token: string): void {
	database.query("DELETE FROM meta WHERE key = ? AND value = ?").run(SYNC_PASSES_KEY, token);
}

/**
 * Insert message stats into the database.
 *
 * Forked / branched sessions (see `SessionManager.fork()` and
 * `createBranchedSession()` in `@oh-my-pi/pi-coding-agent`) deep-copy a parent
 * session's entries into a new JSONL — same `entry_id`, `timestamp`, `model`,
 * `provider`, token counts, and `responseId`. The `UNIQUE(session_file,
 * entry_id)` constraint alone keys each row by file, so without the guard
 * below the same provider request would land twice and inflate every
 * aggregate. The {@link ChunkedInsert} fork guard skips inserts whose
 * `(entry_id, timestamp)` already exists under a different `session_file` —
 * first-write-wins across the lineage. Same-file re-syncs still hit the
 * `ON CONFLICT(session_file, entry_id)` upsert below, which re-derives the
 * stored cost (orchestration-aware) and keeps `premium_requests` monotonic, so
 * a forced re-parse repairs historical `premium_requests` and cost fix-ups. It
 * also rewrites the parser-derived `purpose`, `duration` and `ttft`, so a row
 * stored by a build that did not read them from `model_usage` entries is
 * repaired by the same re-parse.
 */
export function insertMessageStats(stats: Iterable<MessageStatsInput>): number {
	if (!db) return 0;

	const columns = [
		"session_file",
		"entry_id",
		"folder",
		"api",
		"timestamp",
		"duration",
		"ttft",
		"stop_reason",
		"error_message",
		"input_tokens",
		"output_tokens",
		"cache_read_tokens",
		"cache_write_tokens",
		"total_tokens",
		"premium_requests",
		"aiu_nano",
		"agent_type",
		"service_tier",
		"purpose",
		"estimated",
		"tokens_known",
		"is_model_usage",
		"model_selector",
		"gateway_request_id",
		"gateway_request_ids",
		...REQUEST_PRICING_COLUMNS,
		"tokens_from_gateway",
		"gateway_status",
	];
	const mutable = columns.filter(
		column => column !== "session_file" && column !== "entry_id" && column !== "premium_requests",
	);
	const writer = new ChunkedInsert(db, {
		verb: "INSERT",
		table: "messages",
		columns,
		identity: ["entry_id", "timestamp"],
		claimWhere: "source = 'omp' AND session_file NOT LIKE 'ledger:%'",
		upsert: `ON CONFLICT(session_file, entry_id) DO UPDATE SET
			duration = excluded.duration,
			ttft = excluded.ttft,
			purpose = excluded.purpose,
			premium_requests = MAX(messages.premium_requests, excluded.premium_requests),
			${mutable.map(column => `${column} = excluded.${column}`).join(", ")}
		WHERE messages.premium_requests < excluded.premium_requests
			OR ${mutable.map(column => `messages.${column} IS NOT excluded.${column}`).join(" OR ")}`,
	});
	return atomically(db, () => {
		for (const s of stats) {
			const pricing = resolveRequestPricing({ ...s, source: "omp" });
			const reportedNano = s.usage.aiu?.nano;
			const aiuNano = isValidAiuNano(reportedNano) ? reportedNano : null;
			writer.add(
				s.sessionFile,
				[s.entryId, s.timestamp],
				[
					s.sessionFile,
					s.entryId,
					s.folder,
					s.api,
					s.timestamp,
					s.duration,
					s.ttft,
					s.stopReason,
					s.errorMessage,
					s.usage.input,
					s.usage.output,
					s.usage.cacheRead,
					s.usage.cacheWrite,
					s.usage.totalTokens,
					s.usage.premiumRequests ?? 0,
					aiuNano,
					s.agentType,
					s.serviceTier ?? null,
					s.purpose ?? null,
					s.estimated === true ? 1 : 0,
					s.tokensKnown === false ? 0 : 1,
					s.isModelUsage === true ? 1 : 0,
					s.modelSelector ?? null,
					s.gatewayRequestId ?? null,
					JSON.stringify(gatewayRequestIds(s.gatewayRequestIds)),
					...requestPricingValues(pricing, serializeSourceCost(s.usage.cost), serializePricingUsage(s.usage)),
					0,
					null,
				],
			);
		}
		return writer.finish();
	});
}

/**
 * Get total message count.
 */
export function getMessageCount(): number {
	if (!db) return 0;
	const predicate = sourcePredicate();
	const stmt = db.query(`SELECT COUNT(*) as count FROM messages WHERE ${predicate.sql}`);
	const row = stmt.get(...predicate.params) as { count: number };
	return row.count;
}

/**
 * Close the database connection.
 */
export function closeDb(): void {
	if (db) {
		db.close();
		db = null;
	}
}

function rowToMessageStats(row: any): MessageStats {
	return {
		id: row.id,
		sessionFile: row.session_file,
		entryId: row.entry_id,
		folder: row.folder,
		model: row.model,
		provider: row.provider,
		route: row.route,
		rawProvider: row.raw_provider,
		rawModel: row.raw_model,
		costProvenance: row.cost_provenance,
		pricingReason: row.pricing_reason ?? null,
		api: row.api,
		timestamp: row.timestamp,
		duration: row.duration,
		ttft: row.ttft,
		stopReason: row.stop_reason as StopReason,
		errorMessage: row.error_message,
		usage: {
			...(row.pricing_usage ? JSON.parse(row.pricing_usage) : {}),
			input: row.input_tokens,
			output: row.output_tokens,
			cacheRead: row.cache_read_tokens,
			cacheWrite: row.cache_write_tokens,
			totalTokens: row.total_tokens,
			premiumRequests: row.premium_requests ?? 0,
			...(row.aiu_nano !== null && row.aiu_nano !== undefined ? { aiu: { nano: row.aiu_nano as number } } : {}),
			cost: {
				input: row.cost_input,
				output: row.cost_output,
				cacheRead: row.cost_cache_read,
				cacheWrite: row.cost_cache_write,
				total: row.cost_total,
			},
		},
		agentType: (row.agent_type as AgentType) ?? "main",
		purpose: (row.purpose as string | null) ?? null,
		serviceTier: (row.service_tier as ServiceTier | null) ?? null,
		costUnpriced: row.cost_unpriced === 1,
		source: row.source ?? "omp",
		isModelUsage: row.is_model_usage === 1,
		tokensFromGateway: row.tokens_from_gateway === 1,
		gatewayStatus: row.gateway_status ?? null,
		tokensKnown: row.tokens_known !== 0,
		estimated: row.estimated === 1,
		gatewayRequestId: row.gateway_request_id ?? undefined,
		gatewayRequestIds: gatewayRequestIds(row.gateway_request_ids ? JSON.parse(row.gateway_request_ids) : undefined),
		modelSelector: row.model_selector ?? undefined,
	};
}

export function getRecentRequests(limit = 100): MessageStats[] {
	if (!db) return [];
	const predicate = sourcePredicate();
	const stmt = db.query(`
		SELECT * FROM messages WHERE ${predicate.sql}
		ORDER BY timestamp DESC 
		LIMIT ?
	`);
	return stmt.all(...predicate.params, limit).map(rowToMessageStats);
}

export function getRecentErrors(limit = 100, cutoff?: number | null): MessageStats[] {
	if (!db) return [];
	const hasCutoff = cutoff !== undefined && cutoff !== null;
	const predicate = sourcePredicate();
	const stmt = db.query(`
		SELECT * FROM messages
		WHERE stop_reason = 'error' AND ${predicate.sql}
		${hasCutoff ? "AND timestamp >= ?" : ""}
		ORDER BY timestamp DESC
		LIMIT ?
	`);
	const rows = hasCutoff ? stmt.all(...predicate.params, cutoff, limit) : stmt.all(...predicate.params, limit);
	return rows.map(rowToMessageStats);
}

export function getMessageById(id: number): MessageStats | null {
	if (!db) return null;
	const predicate = sourcePredicate();
	const stmt = db.query(`SELECT * FROM messages WHERE id = ? AND ${predicate.sql}`);
	const row = stmt.get(id, ...predicate.params);
	return row ? rowToMessageStats(row) : null;
}
/**
 * Per-local-day activity aggregates for the last `days` days, oldest first.
 * Self-initializing (opens the stats DB on first use) so the coding-agent TUI
 * can query without the dashboard server's init flow. Days use the machine's
 * timezone — this is a localhost tool, same rationale as
 * {@link getProviderHourlyBurn}. Reads the hourly rollup, falling back to the
 * raw rows while its rebuild backlog is too large for exact reads.
 */
export async function getDailyActivity(days = 371): Promise<DailyActivityPoint[]> {
	return dailyActivity(await initDb(), days);
}

/**
 * {@link getDailyActivity} from the stored rows through a connection of its
 * own that never writes: no schema setup or one-time pass runs first, so
 * another process holding the write lock never delays or fails it (WAL
 * readers do not wait for writers). Returns null when the stats database
 * cannot be opened, as before one exists.
 */
export function readDailyActivity(days = 371): DailyActivityPoint[] | null {
	let reader: Database;
	try {
		reader = new Database(getStatsDbPath(), { readwrite: true, create: false });
	} catch {
		// `create: false` refuses to open a database that does not exist yet.
		return null;
	}
	try {
		reader.run(busyTimeoutPragma());
		reader.run("PRAGMA query_only = 1");
		return dailyActivity(reader, days);
	} finally {
		reader.close();
	}
}

function dailyActivity(database: Database, days: number): DailyActivityPoint[] {
	const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
	const rolled = getDailyActivityFromRollup(cutoff, database);
	if (rolled) return rolled;
	const predicate = sourcePredicate();
	const stmt = database.query(`
		SELECT
			date(timestamp / 1000, 'unixepoch', 'localtime') as day,
			SUM(cost_total) as cost,
			COUNT(*) as requests,
			SUM(total_tokens) as total_tokens
		FROM messages
		WHERE timestamp >= ? AND ${predicate.sql}
		GROUP BY day
		ORDER BY day ASC
	`);
	const rows = stmt.all(cutoff, ...predicate.params) as Array<{
		day: string;
		cost: number | null;
		requests: number;
		total_tokens: number | null;
	}>;
	return rows.map(row => ({
		day: row.day,
		cost: row.cost ?? 0,
		requests: row.requests,
		totalTokens: row.total_tokens ?? 0,
	}));
}

/**
 * Reset `file_offsets` (and any existing `user_messages` rows) so the next
 * successful sync re-parses every session and re-derives behavioral metrics.
 * Run once per metric-definition bump; the meta sentinel is only marked
 * complete after `syncAllSessions` finishes. Older timestamp sentinel values
 * are treated as pending so a failed compiled-binary sync cannot permanently
 * suppress the backfill.
 *
 * - v1: initial introduction of `user_messages`.
 * - v2: yelling-sentence metric replaces caps-word counts; existing rows are
 *   computed under the old definition and must be discarded.
 * - v3: drama runs collapsed into `anguish` (drama + elongated interjections
 *   + `dude` + dot runs), scored on a stripped prose body and gated on
 *   line count. Existing rows used the narrower definition.
 * - v4: added `negation` / `repetition` / `blame` signals and fixed a
 *   latent word-boundary bug in the profanity / anguish regexes that had
 *   left those metrics matching nothing in real prose.
 * - v5: renamed `yelling_sentences` column to `yelling` to match the other
 *   single-word signal columns (profanity, anguish, negation, ...).
 * - v6: dropped `git` from the profanity word list - it collided with the
 *   version-control tool name, so existing rows over-counted profanity.
 * - v7: false-positive trim measured against the real corpus: dot runs
 *   (`..`/`...`) no longer count as anguish; profanity list dropped
 *   technical-collision words (`dummy`, `blast`, `knob`, `trash`, `crud`,
 *   `garbage`, ...), opinion/dislike words (`useless`, `awful`, `hate`,
 *   `meh`, ...) and moved `ugh`/`argh`/`grr` interjections to anguish;
 *   yelling now requires multi-word caps (filenames like `AGENTS.md` no
 *   longer fragment into all-caps sentences); bare leading `no` only
 *   counts as negation when used as an interjection, not a determiner.
 * - v8: `no-op`-style compounds no longer count as corrective negation
 *   (hyphen after bare `no` only counts as a separator when it isn't
 *   gluing a compound word), and three measured false-negative clusters
 *   were recovered: sad emoticons (`:(`) score anguish, `why (would|did)
 *   you` scores blame, `makes (no|zero) sense` scores negation. v7
 *   shipped briefly without these, so any database that completed the v7
 *   backfill needs one more re-derive.
 * - v9: stored judge prose (`prose` / `prose_hash`) for the frustration
 *   judge, so every session re-parses once to populate it. Verdicts live in
 *   `frustration_verdicts`, keyed by prose hash, which this reset never touches.
 * - v10: excluded agent-attributed user-role messages, which diluted user
 *   frustration rates and could be judged as user complaints.
 *
 * Existing `messages` rows are unaffected - `INSERT OR IGNORE` keeps them.
 */
function backfillUserMessages(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(USER_MESSAGES_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!shouldResetBackfill(row?.value)) return;

	database.run("DELETE FROM user_messages");
	database.run("DELETE FROM file_offsets");
	database
		.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
		.run(USER_MESSAGES_BACKFILL_KEY, BACKFILL_PENDING);
}

/**
 * Introduce and sanitize historical tool calls by replaying their transcripts.
 * Databases already on v2 need only v3 outcome reclassification: reconcile
 * them in place so unavailable transcripts and external ledger rows survive.
 * PENDING prevents repeating the reset on subsequent inits.
 */
function backfillToolCalls(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(TOOL_CALLS_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!shouldResetBackfill(row?.value)) return;

	const previous = database.query("SELECT value FROM meta WHERE key = 'tool_calls_v2'").get() as
		| { value: string }
		| undefined;
	if (shouldResetBackfill(previous?.value)) {
		database.run("DELETE FROM tool_calls");
		database.run("DELETE FROM file_offsets");
	} else {
		database
			.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
			.run("session_reconciliation", BACKFILL_PENDING);
	}
	database
		.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
		.run(TOOL_CALLS_BACKFILL_KEY, BACKFILL_PENDING);
}

/** Reclassify historical tool outcomes without deleting rows or invalidating parser cursors. */
function backfillToolOutcomes(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(TOOL_OUTCOMES_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!shouldResetBackfill(row?.value)) return;
	const markPending = database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	markPending.run("session_reconciliation", BACKFILL_PENDING);
	markPending.run(TOOL_OUTCOMES_BACKFILL_KEY, BACKFILL_PENDING);
}

/**
 * Replay source transcripts once to recover original charges and pricing-only
 * usage metadata. The v2 pass separates old catalog estimates from source costs
 * and retains orchestration/cache-lifetime inputs for later catalog refreshes.
 * Existing rows stay authoritative until their source files can be reread.
 * Re-inserts are idempotent; only parser cursors are invalidated.
 */
function backfillReingestCosts(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(COST_REINGEST_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!shouldResetBackfill(row?.value)) return;

	database.run("DELETE FROM file_offsets");
	database
		.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
		.run(COST_REINGEST_BACKFILL_KEY, BACKFILL_PENDING);
}

/**
 * Recover the original missing-price marker migration for older databases.
 * Requests remain stored while the next sync recovers timestamps and charges
 * through the shared pricing resolver.
 */
function backfillUnpricedCosts(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(COST_UNPRICED_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!shouldResetBackfill(row?.value)) return;

	database.run("DELETE FROM file_offsets");
	database
		.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
		.run(COST_UNPRICED_BACKFILL_KEY, BACKFILL_PENDING);
}

/** Replay kind metadata without deleting rows whose original files may no longer be available. */
function backfillModelUsageKind(database: Database): void {
	database.transaction(() => {
		const row = database
			.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
			.get(MODEL_USAGE_KIND_BACKFILL_KEY);
		if (!shouldResetBackfill(row?.value)) return;
		database.run("DELETE FROM file_offsets");
		database
			.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
			.run(MODEL_USAGE_KIND_BACKFILL_KEY, BACKFILL_PENDING);
	})();
}

/**
 * Reclassify pre-existing `messages` rows by agent type once, after the
 * `agent_type` column is added to an older database (every prior row defaulted
 * to 'main' on the ALTER). Classification is purely path-based — derived from
 * the stored `session_file` — so no session re-parse is needed. Idempotent and
 * crash-safe: enrolled (PENDING) only at migration time in {@link initDb} and
 * marked COMPLETE inside the same transaction that applies the updates, so an
 * interrupted run rolls back and retries on the next init.
 */
function backfillAgentType(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(AGENT_TYPE_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (row?.value !== BACKFILL_PENDING) return;

	const sessionFiles = database.query("SELECT DISTINCT session_file FROM messages WHERE source = 'omp'").all() as {
		session_file: string;
	}[];
	const update = database.query("UPDATE messages SET agent_type = ? WHERE session_file = ?");
	const markComplete = database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	const apply = database.transaction(() => {
		for (const { session_file } of sessionFiles) {
			const agentType = classifyAgentType(session_file);
			// Rows already default to 'main'; only the nested transcripts move.
			if (agentType !== "main") update.run(agentType, session_file);
		}
		markComplete.run(AGENT_TYPE_BACKFILL_KEY, BACKFILL_COMPLETE);
	});
	apply();
}

/**
 * One-shot collapse of forked-session duplicates that landed under the old
 * `UNIQUE(session_file, entry_id)`-only invariant. `SessionManager.fork()`
 * and `createBranchedSession()` deep-copy a parent's entries into the new
 * JSONL — same `entry_id`, `timestamp`, `model`, `responseId`, token counts,
 * cost — and the previous insert path counted both files toward request /
 * token / cost totals. The migration keeps the lowest-`id` row per
 * `(entry_id, timestamp)` group (almost always the parent — sessions are
 * filename-timestamped and sync processes them in name order, so the
 * originating file lands first) and drops every other copy. Same fix on
 * `user_messages` since forks copy user entries too. Idempotent and
 * crash-safe: enrolled at module-load via the `meta` sentinel, marked
 * COMPLETE inside the same transaction so an aborted run rolls back and
 * retries on the next init.
 */
function backfillForkDuplicates(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(FORK_DEDUPE_KEY) as
		| { value: string }
		| undefined;
	if (row?.value === BACKFILL_COMPLETE) return;

	const markComplete = database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	const apply = database.transaction(() => {
		database.run(`
			DELETE FROM messages
			WHERE source = 'omp' AND id NOT IN (
				SELECT MIN(id) FROM messages WHERE source = 'omp' GROUP BY entry_id, timestamp
			)
		`);
		database.run(`
			DELETE FROM user_messages
			WHERE id NOT IN (
				SELECT MIN(id) FROM user_messages GROUP BY entry_id, timestamp
			)
		`);
		markComplete.run(FORK_DEDUPE_KEY, BACKFILL_COMPLETE);
	});
	apply();
}

/**
 * Re-parse, once, every session holding a user message without a responding
 * model, by dropping its cursor; the next sync re-reads it from byte zero and
 * the guarded `updateUserMessageLinks` UPDATE fills each row whose reply is now
 * found. Every other cursor stays, so this never re-parses the whole history.
 */
function repairUserMessageLinks(database: Database): void {
	const row = database
		.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
		.get(USER_MESSAGE_LINKS_REPAIR_KEY);
	if (row?.value === BACKFILL_COMPLETE) return;
	database.transaction(() => {
		database.run(
			"DELETE FROM file_offsets WHERE session_file IN (SELECT session_file FROM user_messages WHERE model IS NULL)",
		);
		database
			.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
			.run(USER_MESSAGE_LINKS_REPAIR_KEY, BACKFILL_COMPLETE);
	})();
}

/**
 * One-shot wipe of `file_offsets` so the next sync re-parses every session
 * and re-derives `premium_requests` from recorded `service_tier_change`
 * entries. Earlier ingestions captured priority OpenAI traffic with
 * `premium_requests = 0` because the AI layer only set the field for GitHub
 * Copilot traffic. The parser now folds priority requests into the same
 * counter; combined with the UPSERT in `insertMessageStats`, a single sync
 * pass brings the messages table up to date without touching any other
 * column. Idempotent: gated by a sentinel row in `meta`.
 */
function backfillPriorityPremiumRequests(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(PRIORITY_PREMIUM_REQUESTS_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!shouldResetBackfill(row?.value)) return;

	database.run("DELETE FROM file_offsets");
	database
		.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
		.run(PRIORITY_PREMIUM_REQUESTS_BACKFILL_KEY, BACKFILL_PENDING);
}

/**
 * Settle every full-session backfill after a successful sync pass. Writes only
 * when one is unsettled, so a settled sync takes no write lock here.
 */
export function markSessionBackfillsComplete(): void {
	if (!db) return;
	const keys = [
		USER_MESSAGES_BACKFILL_KEY,
		TOOL_CALLS_BACKFILL_KEY,
		TOOL_OUTCOMES_BACKFILL_KEY,
		PRIORITY_PREMIUM_REQUESTS_BACKFILL_KEY,
		COST_REINGEST_BACKFILL_KEY,
		COST_UNPRICED_BACKFILL_KEY,
		MODEL_USAGE_KIND_BACKFILL_KEY,
	];
	const value = db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?");
	if (keys.every(key => value.get(key)?.value === BACKFILL_COMPLETE)) return;
	const markComplete = db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	db.transaction(() => {
		for (const key of keys) markComplete.run(key, BACKFILL_COMPLETE);
	})();
}

/**
 * Insert user-message stats. Idempotent via UNIQUE(session_file, entry_id).
 * The fork guard matches {@link insertMessageStats}: forks copy user entries
 * verbatim into the child JSONL, so the same `(entry_id, timestamp)` must not
 * land twice across different session files.
 */
export function insertUserMessageStats(stats: Iterable<UserMessageStats>): number {
	if (!db) return 0;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT OR IGNORE",
		table: "user_messages",
		columns: [
			"session_file",
			"entry_id",
			"folder",
			"timestamp",
			"model",
			"provider",
			"chars",
			"words",
			"yelling",
			"profanity",
			"anguish",
			"negation",
			"repetition",
			"blame",
			"prose",
			"prose_hash",
		],
		identity: ["entry_id", "timestamp"],
	});
	return atomically(db, () => {
		for (const s of stats) {
			writer.add(
				s.sessionFile,
				[s.entryId, s.timestamp],
				[
					s.sessionFile,
					s.entryId,
					s.folder,
					s.timestamp,
					s.model,
					s.provider,
					s.chars,
					s.words,
					s.yelling,
					s.profanity,
					s.anguish,
					s.negation,
					s.repetition,
					s.blame,
					s.prose,
					s.proseHash,
				],
			);
		}
		return writer.finish();
	});
}

/**
 * Backfill the responding `model`/`provider` on user-message rows that were
 * persisted before their assistant reply was parsed by an incremental tail
 * read. Each row is updated at most once because the `model IS NULL` guard
 * short-circuits subsequent passes.
 *
 * Returns the number of rows actually updated.
 */
export function updateUserMessageLinks(links: Iterable<UserMessageLink>): number {
	if (!db) return 0;

	const stmt = db.query(`
		UPDATE user_messages
		   SET model = ?, provider = ?
		 WHERE session_file = ? AND entry_id = ? AND model IS NULL
	`);

	let updated = 0;
	atomically(db, () => {
		for (const link of links) {
			const result = stmt.run(link.model, link.provider, link.sessionFile, link.entryId);
			if (result.changes > 0) updated++;
		}
	});
	return updated;
}

/** Frustration tallies of one responding (model, provider) pair, before identity merging. */
export interface FrustrationModelRow extends FrustrationCounts {
	model: string;
	provider: string | null;
	/** Earliest message timestamp (ms) in range. */
	firstSeen: number;
}

/** One unique unjudged prose text: identical messages share a hash and one verdict. */
export interface PendingProse {
	hash: string;
	prose: string;
}

/** Cached judge verdict for one prose hash. */
export interface FrustrationVerdict {
	proseHash: string;
	/** P(clearly annoyed) + P(angry) on the `annoyed` score question. */
	pAnnoyed: number;
	/** P(angry, hostile, or swearing). */
	pAngry: number;
	/** Most likely `target` choice: `assistant`, `other`, or `none`. */
	target: string;
	/** `provider/model` that produced the verdict. */
	judge: string;
	judgedAt: number;
}

interface FrustrationCountsRow {
	messages: number;
	judged: number;
	annoyed: number;
	at_assistant: number;
	angry: number;
}

interface FrustrationModelSqlRow extends FrustrationCountsRow {
	model: string;
	provider: string | null;
	first_seen: number;
}

// Each message is classified once: by its cached verdict when `v` joined,
// else by the regex signals stored at ingest. Keep in sync with the rules
// documented on `FrustrationCounts` / `frustration.ts`.
const JUDGED_SQL = "v.prose_hash IS NOT NULL";
const JUDGED_ANNOYED_SQL = "v.p_annoyed >= 0.5";
const JUDGED_AT_ASSISTANT_SQL = `${JUDGED_ANNOYED_SQL} AND v.target = 'assistant'`;
const REGEX_AT_ASSISTANT_SQL = "u.negation + u.repetition + u.blame > 0";
const FRUSTRATION_COUNTS_SQL = `
	COUNT(*) AS messages,
	COALESCE(SUM(${JUDGED_SQL}), 0) AS judged,
	COALESCE(SUM(CASE WHEN ${JUDGED_SQL} THEN ${JUDGED_ANNOYED_SQL}
		ELSE u.yelling + u.profanity + u.anguish + u.negation + u.repetition + u.blame > 0 END), 0) AS annoyed,
	COALESCE(SUM(CASE WHEN ${JUDGED_SQL} THEN ${JUDGED_AT_ASSISTANT_SQL}
		ELSE ${REGEX_AT_ASSISTANT_SQL} END), 0) AS at_assistant,
	COALESCE(SUM(CASE WHEN ${JUDGED_SQL} THEN ${JUDGED_AT_ASSISTANT_SQL} AND v.p_angry >= 0.5
		ELSE ${REGEX_AT_ASSISTANT_SQL} AND (u.profanity > 0 OR u.yelling > 0) END), 0) AS angry
`;

function hasRangeCutoff(cutoff: number | null | undefined): cutoff is number {
	return cutoff !== null && cutoff !== undefined && cutoff > 0;
}

function toFrustrationCounts(row: FrustrationCountsRow | undefined): FrustrationCounts {
	return {
		messages: row?.messages ?? 0,
		judged: row?.judged ?? 0,
		annoyed: row?.annoyed ?? 0,
		atAssistant: row?.at_assistant ?? 0,
		angry: row?.angry ?? 0,
	};
}

/** Frustration tallies over every user message with prose in range, linked to a model or not. */
export function getFrustrationOverall(cutoff?: number | null): FrustrationCounts {
	if (!db) return toFrustrationCounts(undefined);
	const hasCutoff = hasRangeCutoff(cutoff);
	const stmt = db.query(`
		SELECT ${FRUSTRATION_COUNTS_SQL}
		FROM user_messages u
		LEFT JOIN frustration_verdicts v ON v.prose_hash = u.prose_hash
		WHERE u.prose != ''${hasCutoff ? " AND u.timestamp >= ?" : ""}
	`);
	const row = (hasCutoff ? stmt.get(cutoff) : stmt.get()) as FrustrationCountsRow | undefined;
	return toFrustrationCounts(row);
}

/**
 * Frustration tallies per responding (model, provider) over the range. User
 * messages that never got a reply (null model) are only in the overall tally.
 */
export function getFrustrationByModel(cutoff?: number | null): FrustrationModelRow[] {
	if (!db) return [];
	const hasCutoff = hasRangeCutoff(cutoff);
	const stmt = db.query(`
		SELECT u.model AS model, u.provider AS provider, MIN(u.timestamp) AS first_seen, ${FRUSTRATION_COUNTS_SQL}
		FROM user_messages u
		LEFT JOIN frustration_verdicts v ON v.prose_hash = u.prose_hash
		WHERE u.prose != '' AND u.model IS NOT NULL${hasCutoff ? " AND u.timestamp >= ?" : ""}
		GROUP BY u.model, u.provider
	`);
	const rows = (hasCutoff ? stmt.all(cutoff) : stmt.all()) as FrustrationModelSqlRow[];
	return rows.map(row => ({
		model: row.model,
		provider: row.provider,
		firstSeen: row.first_seen,
		...toFrustrationCounts(row),
	}));
}

/** Unique unjudged prose in range, one row per prose hash. */
function pendingProseSql(hasCutoff: boolean): string {
	return `
		SELECT u.prose_hash AS hash, MIN(u.prose) AS prose
		FROM user_messages u
		WHERE u.prose != ''${hasCutoff ? " AND u.timestamp >= ?" : ""}
		  AND NOT EXISTS (SELECT 1 FROM frustration_verdicts v WHERE v.prose_hash = u.prose_hash)
		GROUP BY u.prose_hash
	`;
}

/** Unique prose texts in range that have no cached verdict yet. */
export function getPendingFrustrationProse(cutoff?: number | null): PendingProse[] {
	if (!db) return [];
	const hasCutoff = hasRangeCutoff(cutoff);
	const stmt = db.query(pendingProseSql(hasCutoff));
	return (hasCutoff ? stmt.all(cutoff) : stmt.all()) as PendingProse[];
}

/** Count and total characters of {@link getPendingFrustrationProse} without loading the text. */
export function getPendingFrustrationTotals(cutoff?: number | null): { messages: number; chars: number } {
	if (!db) return { messages: 0, chars: 0 };
	const hasCutoff = hasRangeCutoff(cutoff);
	const stmt = db.query(
		`SELECT COUNT(*) AS messages, COALESCE(SUM(LENGTH(prose)), 0) AS chars FROM (${pendingProseSql(hasCutoff)})`,
	);
	const row = (hasCutoff ? stmt.get(cutoff) : stmt.get()) as { messages: number; chars: number } | undefined;
	return { messages: row?.messages ?? 0, chars: row?.chars ?? 0 };
}

/**
 * Cache (or replace) verdicts, all in one transaction: a judge run lands
 * dozens per second, and a commit per verdict would contend with ingest for
 * the write lock every time.
 */
export function upsertFrustrationVerdicts(verdicts: readonly FrustrationVerdict[]): void {
	if (!db || verdicts.length === 0) return;
	const database = db;
	const stmt = database.query(
		`INSERT OR REPLACE INTO frustration_verdicts (prose_hash, p_annoyed, p_angry, target, judge, judged_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	);
	database.transaction(() => {
		for (const v of verdicts) stmt.run(v.proseHash, v.pAnnoyed, v.pAngry, v.target, v.judge, v.judgedAt);
	})();
}

/**
 * Insert tool-call rows. Idempotent via UNIQUE(session_file, tool_call_id);
 * the fork guard mirrors {@link insertMessageStats}: forked
 * sessions deep-copy assistant entries (same `entry_id`, `timestamp`, and
 * tool-call ids under a new file), so first-write-wins across the lineage
 * keeps aggregates from double counting. Keyed on the assistant entry
 * identity, not the call id alone — provider call ids are not a global
 * namespace across unrelated sessions.
 */
export function insertToolCalls(calls: Iterable<ToolCallStats>): number {
	if (!db) return 0;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT OR IGNORE",
		table: "tool_calls",
		columns: [
			"session_file",
			"entry_id",
			"tool_call_id",
			"folder",
			"tool_name",
			"model",
			"provider",
			"timestamp",
			"agent_type",
			"calls_in_turn",
			"args_chars",
			"result_chars",
			"is_error",
		],
		identity: ["entry_id", "timestamp", "tool_call_id"],
		claimWhere: "session_file NOT LIKE 'ledger:%'",
	});
	return atomically(db, () => {
		for (const c of calls) {
			writer.add(
				c.sessionFile,
				[c.entryId, c.timestamp, c.toolCallId],
				[
					c.sessionFile,
					c.entryId,
					c.toolCallId,
					c.folder,
					c.toolName,
					c.model,
					c.provider,
					c.timestamp,
					c.agentType,
					c.callsInTurn,
					c.argsChars,
					c.resultChars ?? null,
					c.isError === undefined ? null : c.isError ? 1 : 0,
				],
			);
		}
		return writer.finish();
	});
}

/**
 * Attach result size / error flag to persisted tool-call rows. Results can
 * land in a later incremental sync pass than the call that produced them, so
 * this is an UPDATE keyed by (session_file, tool_call_id). The changed-value
 * guard keeps re-syncs idempotent while allowing historical classifications
 * to be repaired; rows skipped by the fork guard simply never match.
 */
export function updateToolResults(links: Iterable<ToolResultLink>): number {
	if (!db) return 0;

	const stmt = db.query<{ id: number }, [number, number, string, string, number, number]>(`
		UPDATE tool_calls
		SET result_chars = ?, is_error = ?
		WHERE session_file = ? AND tool_call_id = ? AND (result_chars IS NOT ? OR is_error IS NOT ?)
		RETURNING id
	`);

	let updated = 0;
	atomically(db, () => {
		for (const link of links) {
			const error = Number(link.isError);
			if (stmt.get(link.resultChars, error, link.sessionFile, link.toolCallId, link.resultChars, error)) updated++;
		}
	});
	return updated;
}

/**
 * Insert snapcompact compaction rows. Forked transcripts copy compaction
 * entries verbatim, so the fork guard keeps one row per entry across the lineage.
 */
export function insertSnapcompactCompactions(rows: Iterable<SnapcompactCompactionStats>): number {
	if (!db) return 0;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT OR IGNORE",
		table: "snapcompact_compactions",
		columns: ["session_file", "entry_id", "folder", "timestamp", "tokens_before", "tokens_after"],
		identity: ["entry_id", "timestamp"],
	});
	return atomically(db, () => {
		for (const row of rows) {
			writer.add(
				row.sessionFile,
				[row.entryId, row.timestamp],
				[row.sessionFile, row.entryId, row.folder, row.timestamp, row.tokensBefore, row.tokensAfter],
			);
		}
		return writer.finish();
	});
}

/**
 * Upsert tool approval prompt records. Request and resolution entries can land
 * in different incremental sync passes; `COALESCE` merges whichever arrives
 * later without clobbering fields already persisted. Fork copies sharing the
 * same `tool_call_id` route to the existing owner's `session_file` so a new
 * outcome recorded only in a fork still merges into the deduplicated row.
 */
export function upsertToolApprovals(rows: Iterable<ToolApprovalStats>): number {
	if (!db) return 0;
	const mergeColumns = [
		"parent_tool_call_id",
		"approval_mode",
		"requested_at",
		"request_reason",
		"approved",
		"resolved_at",
		"resolve_reason",
	] as const;
	const coalesce = (column: string) => `${column} = COALESCE(tool_approvals.${column}, excluded.${column})`;
	const changed = (column: string) =>
		`COALESCE(tool_approvals.${column}, excluded.${column}) IS NOT tool_approvals.${column}`;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT",
		table: "tool_approvals",
		columns: [
			"session_file",
			"tool_call_id",
			"parent_tool_call_id",
			"folder",
			"tool_name",
			"approval_mode",
			"requested_at",
			"request_reason",
			"approved",
			"resolved_at",
			"resolve_reason",
		],
		identity: ["tool_call_id"],
		upsert: `ON CONFLICT(session_file, tool_call_id) DO UPDATE SET
			${mergeColumns.map(coalesce).join(",\n")}
			WHERE ${mergeColumns.map(changed).join("\n\t\t\tOR ")}`,
	});
	const findOwner = db.query<{ session_file: string }, [string]>(
		"SELECT session_file FROM tool_approvals WHERE tool_call_id = ? LIMIT 1",
	);
	const ownerByCallId = new Map<string, string>();
	return atomically(db, () => {
		for (const row of rows) {
			let owner = ownerByCallId.get(row.toolCallId);
			if (owner === undefined) {
				owner = findOwner.get(row.toolCallId)?.session_file ?? row.sessionFile;
				ownerByCallId.set(row.toolCallId, owner);
			}
			writer.add(
				owner,
				[row.toolCallId],
				[
					owner,
					row.toolCallId,
					row.parentToolCallId ?? null,
					row.folder,
					row.toolName,
					row.approvalMode ?? null,
					row.requestedAt ?? null,
					row.requestReason ?? null,
					row.approved === undefined ? null : row.approved ? 1 : 0,
					row.resolvedAt ?? null,
					row.resolveReason ?? null,
				],
			);
		}
		return writer.finish();
	});
}

/** Tables the parser fills for the Spotlight dashboard, all keyed by `session_file`. */
const SPOTLIGHT_TABLES = [
	"spotlight_sessions",
	"spotlight_results",
	"spotlight_calls",
	"spotlight_requests",
	"spotlight_needs",
] as const;

/** Record each experiment session's first Spotlight marker; a later one (a resumed session) never replaces it. */
export function insertSpotlightSessions(rows: Iterable<SpotlightSessionRow>): number {
	if (!db) return 0;
	const stmt = db.query(`
		INSERT OR IGNORE INTO spotlight_sessions (session_file, folder, marked_at, cwd, title)
		VALUES (?, ?, ?, ?, ?)
	`);
	let changes = 0;
	atomically(db, () => {
		for (const r of rows) {
			changes += stmt.run(r.sessionFile, r.folder, r.markedAt, r.cwd, r.title).changes;
		}
	});
	return changes;
}

export function updateSpotlightTitles(rows: Iterable<{ sessionFile: string; title: string }>): number {
	if (!db) return 0;
	const stmt = db.query("UPDATE spotlight_sessions SET title = ? WHERE session_file = ?");
	let changes = 0;
	atomically(db, () => {
		for (const r of rows) changes += stmt.run(r.title, r.sessionFile).changes;
	});
	return changes;
}

/**
 * Upsert evaluated results. The shape entry and the result message can land in
 * different tail parses: the shape entry brings Spotlight's usage and timing,
 * the result's details the hidden lines and named artifacts, and either may
 * come first. Fork copies of a call (same tool call id under another
 * transcript) are skipped, first writer wins.
 */
export function upsertSpotlightShapes(rows: Iterable<SpotlightShapeRow>): number {
	if (!db) return 0;
	const fromDetails = (column: string) =>
		`${column} = CASE WHEN excluded.has_details = 1 THEN excluded.${column} ELSE spotlight_results.${column} END`;
	const coalesce = (column: string) => `${column} = COALESCE(excluded.${column}, spotlight_results.${column})`;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT",
		table: "spotlight_results",
		columns: [
			"session_file",
			"tool_call_id",
			"timestamp",
			"tool",
			"in_chars",
			"out_chars",
			"in_tokens",
			"out_tokens",
			"steps",
			"has_details",
			"holdout",
			"original_url",
			"path",
			"start_line",
			"lines",
			"hidden",
			"hidden_lines",
			"artifacts",
			"sp_calls",
			"sp_failures",
			"sp_failure_causes",
			"sp_ms",
			"sp_cost",
			"shape_ms",
			"plain_chars",
			"plain_tokens",
			"capped_tokens",
			"score_free",
			"heat",
			"kept",
			"gated",
			"windows",
			"sp_reranked",
		],
		identity: ["tool_call_id"],
		upsert: `ON CONFLICT(session_file, tool_call_id) DO UPDATE SET
			${["tool", "in_chars", "out_chars", "in_tokens", "out_tokens", "steps", "hidden_lines"].map(fromDetails).join(",\n")},
			${["original_url", "path", "start_line", "lines", "hidden", "artifacts", "sp_calls", "sp_failures", "sp_failure_causes", "sp_ms", "sp_cost", "shape_ms", "plain_chars", "plain_tokens", "capped_tokens", "heat", "kept", "windows"].map(coalesce).join(",\n")},
			has_details = MAX(spotlight_results.has_details, excluded.has_details),
			holdout = MAX(spotlight_results.holdout, excluded.holdout),
			score_free = MAX(spotlight_results.score_free, excluded.score_free),
			gated = MAX(spotlight_results.gated, excluded.gated),
			sp_reranked = MAX(spotlight_results.sp_reranked, excluded.sp_reranked)`,
	});
	return atomically(db, () => {
		for (const r of rows) {
			const o = r.original;
			writer.add(
				r.sessionFile,
				[r.toolCallId],
				[
					r.sessionFile,
					r.toolCallId,
					r.timestamp,
					r.tool,
					r.inChars,
					r.outChars,
					r.inTokens,
					r.outTokens,
					JSON.stringify(r.steps),
					r.hasDetails ? 1 : 0,
					r.holdout ? 1 : 0,
					o?.url ?? null,
					o?.path ?? null,
					o ? o.start : null,
					o ? o.lines : null,
					o ? JSON.stringify(o.hidden) : null,
					o?.hiddenLines ?? 0,
					r.artifacts ? JSON.stringify(r.artifacts) : null,
					r.spotlight?.calls ?? null,
					r.spotlight?.failures ?? null,
					r.spotlight?.failureCauses ? JSON.stringify(r.spotlight.failureCauses) : null,
					r.spotlight?.ms ?? null,
					r.spotlight?.costUsd ?? null,
					r.shapeMs,
					r.plainChars,
					r.plainTokens,
					r.cappedTokens,
					r.scoreFree ? 1 : 0,
					o?.heat ?? null,
					o ? JSON.stringify(o.kept) : null,
					r.gated ? 1 : 0,
					o && o.windows.length > 1 ? JSON.stringify(o.windows) : null,
					r.spotlight?.reranked ? 1 : 0,
				],
			);
		}
		return writer.finish();
	});
}

/**
 * Merge needed lines of shaped reads: ranges add to the stored ones (a tail parse brings only its own calls'),
 * `open` takes the latest. A fork's copy of another transcript's read is skipped, first writer wins.
 */
export function upsertSpotlightNeeds(rows: Iterable<SpotlightNeedRow>): number {
	if (!db) return 0;
	const database = db;
	const claimed = database.query<{ one: number }, [string, string]>(
		"SELECT 1 AS one FROM spotlight_needs WHERE tool_call_id = ? AND session_file <> ? LIMIT 1",
	);
	const stored = database.query<{ file: string; reread: string; edit: string }, [string, string]>(
		"SELECT file, reread, edit FROM spotlight_needs WHERE session_file = ? AND tool_call_id = ?",
	);
	const write = database.query(
		"INSERT OR REPLACE INTO spotlight_needs (session_file, tool_call_id, file, open, reread, edit) VALUES (?, ?, ?, ?, ?, ?)",
	);
	const ranges = (json: string | undefined): [number, number][] => {
		if (!json) return [];
		const value: unknown = JSON.parse(json);
		return Array.isArray(value)
			? value.filter(
					(pair): pair is [number, number] =>
						Array.isArray(pair) && typeof pair[0] === "number" && typeof pair[1] === "number",
				)
			: [];
	};
	let changes = 0;
	atomically(database, () => {
		for (const r of rows) {
			if (claimed.get(r.toolCallId, r.sessionFile)) continue;
			const old = stored.get(r.sessionFile, r.toolCallId);
			changes += write.run(
				r.sessionFile,
				r.toolCallId,
				// A list read's later parse may first touch another window: the stored file stays.
				old?.file ?? r.file,
				r.open ? 1 : 0,
				JSON.stringify(mergeRanges([...ranges(old?.reread), ...r.reread])),
				JSON.stringify(mergeRanges([...ranges(old?.edit), ...r.edit])),
			).changes;
		}
	});
	return changes;
}

/** Insert experiment-session tool calls; fork copies are skipped as for `tool_calls`. */
export function insertSpotlightCalls(rows: Iterable<SpotlightCallRow>): number {
	if (!db) return 0;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT OR IGNORE",
		table: "spotlight_calls",
		columns: [
			"session_file",
			"tool_call_id",
			"entry_id",
			"timestamp",
			"seq",
			"tool_name",
			"calls_in_turn",
			"target",
			"edits",
			"arg_tokens",
		],
		identity: ["entry_id", "timestamp", "tool_call_id"],
	});
	return atomically(db, () => {
		for (const r of rows) {
			writer.add(
				r.sessionFile,
				[r.entryId, r.timestamp, r.toolCallId],
				[
					r.sessionFile,
					r.toolCallId,
					r.entryId,
					r.timestamp,
					r.seq,
					r.toolName,
					r.callsInTurn,
					r.target,
					r.edits ? JSON.stringify(r.edits) : null,
					r.argTokens ? JSON.stringify(r.argTokens) : null,
				],
			);
		}
		return writer.finish();
	});
}

/** Attach result size and named artifacts to recorded calls (results can land in a later tail parse). */
export function updateSpotlightCallResults(links: Iterable<SpotlightCallResultLink>): number {
	if (!db) return 0;
	const stmt = db.query(`
		UPDATE spotlight_calls SET result_chars = ?, artifacts = ?
		WHERE session_file = ? AND tool_call_id = ? AND result_chars IS NULL
	`);
	let changes = 0;
	atomically(db, () => {
		for (const l of links) {
			changes += stmt.run(l.resultChars, JSON.stringify(l.artifacts), l.sessionFile, l.toolCallId).changes;
		}
	});
	return changes;
}

/** Insert experiment-session main-loop requests; fork copies are skipped as for `messages`. */
export function insertSpotlightRequests(rows: Iterable<SpotlightRequestRow>): number {
	if (!db) return 0;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT OR IGNORE",
		table: "spotlight_requests",
		columns: ["session_file", "entry_id", "timestamp"],
		identity: ["entry_id", "timestamp"],
	});
	return atomically(db, () => {
		for (const r of rows)
			writer.add(r.sessionFile, [r.entryId, r.timestamp], [r.sessionFile, r.entryId, r.timestamp]);
		return writer.finish();
	});
}
