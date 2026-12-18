import type { Usage } from "@oh-my-pi/pi-ai";
import type { ResolvedRequestPricing } from "../pricing";

export type GatewayRequestClass =
	| "chat"
	| "responses"
	| "native-judge"
	| "embedding"
	| "rerank"
	| "speech"
	| "transcription"
	| "image"
	| "video"
	| "ocr"
	| "auxiliary"
	| "unknown";

export interface GatewayRequestMetadata {
	object_type?: unknown;
	provider?: unknown;
	model?: unknown;
	app?: unknown;
	user_agent?: unknown;
}

const TYPESAFE_PROVIDER_CAPABILITIES: Readonly<Record<string, "native-only" | "mixed">> = {
	typesafe: "native-only",
	drex: "native-only",
	classifier: "native-only",
	experientallabs: "mixed",
};

const GATEWAY_OBJECT_CLASSES: Readonly<Record<string, GatewayRequestClass>> = {
	text_completion: "chat",
	text_completion_stream: "chat",
	chat_completion: "chat",
	chat_completion_stream: "chat",
	responses: "responses",
	responses_stream: "responses",
	decisions: "native-judge",
	embedding: "embedding",
	rerank: "rerank",
	speech: "speech",
	speech_stream: "speech",
	transcription: "transcription",
	transcription_stream: "transcription",
	image_generation: "image",
	image_generation_stream: "image",
	image_edit: "image",
	image_edit_stream: "image",
	image_variation: "image",
	video_generation: "video",
	video_edit: "video",
	ocr: "ocr",
};
/** Native SystemOne providers, including explicitly configured compatible vendors. */
export function isTypeSafeCompatibleProvider(provider: unknown): boolean {
	if (typeof provider !== "string") return false;
	const capability = TYPESAFE_PROVIDER_CAPABILITIES[provider.trim().toLowerCase()];
	return capability === "native-only" || capability === "mixed";
}

/** Classify only explicit request kinds and known native judge identities, never chat-size heuristics. */
export function classifyGatewayRequest(request: GatewayRequestMetadata): GatewayRequestClass {
	const objectType = typeof request.object_type === "string" ? request.object_type : "";
	const requestClass = Object.hasOwn(GATEWAY_OBJECT_CLASSES, objectType)
		? GATEWAY_OBJECT_CLASSES[objectType]
		: "unknown";
	if (!isPossiblyJournaledGatewayRequestClass(requestClass)) return requestClass;
	const provider = typeof request.provider === "string" ? request.provider.trim().toLowerCase() : "";
	if (TYPESAFE_PROVIDER_CAPABILITIES[provider] === "native-only") return "native-judge";
	const model = typeof request.model === "string" ? request.model.toLowerCase() : "";
	// A mixed vendor's chat endpoint is not proof of native judgment.
	const nativeModel = model.replace(/^(?:(?:bifrost|team-gateway)\/)*(?:experientallabs\/)?/, "");
	if (
		/^(?:(?:bifrost|team-gateway)\/)*(?:~?typesafe|drex|classifier)\//.test(model) ||
		/^jev(?:-(?:latest|preview|\d+(?:\.\d+){1,2}(?:[-+][a-z0-9.-]+)?))?$/.test(nativeModel) ||
		nativeModel === "drex-latest" ||
		nativeModel === "clef" ||
		nativeModel === "clev"
	) {
		return "native-judge";
	}
	return requestClass;
}

/** Unclassified observations remain conservative; only definitive non-transcript classes are exempt. */
export function isPossiblyJournaledGatewayRequestClass(requestClass: GatewayRequestClass): boolean {
	return requestClass === "chat" || requestClass === "responses" || requestClass === "unknown";
}

export const INFERENCE_OBJECT_TYPES: Readonly<Record<string, true>> = {
	text_completion: true,
	text_completion_stream: true,
	chat_completion: true,
	chat_completion_stream: true,
	responses: true,
	responses_stream: true,
	embedding: true,
	rerank: true,
	speech: true,
	speech_stream: true,
	transcription: true,
	transcription_stream: true,
	image_generation: true,
	image_generation_stream: true,
	image_edit: true,
	image_edit_stream: true,
	image_variation: true,
	video_generation: true,
	video_edit: true,
	ocr: true,
	decisions: true,
};

export const GATEWAY_IN_PROGRESS_STATUSES: Readonly<Record<string, true>> = {
	processing: true,
	pending: true,
	queued: true,
	in_progress: true,
	running: true,
};

/** Unknown/null statuses may describe finished failures; only explicit active states wait. */
export function isGatewayRequestInProgress(value: unknown): boolean {
	const status = typeof value === "string" ? value.trim().toLowerCase() : "";
	return GATEWAY_IN_PROGRESS_STATUSES[status] === true;
}

export type GatewayAccountingStatus = "linked" | "retry" | "gateway" | "pending" | "unjournaled";

export type SourceRecord = Record<string, unknown>;

export function text(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/** Correlation distinguishes the result-producing request from all observed retries. */
export function gatewayRequestIds(value: unknown): string[] {
	return Array.isArray(value)
		? [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))]
		: [];
}

export function sourceCost(value: unknown): Partial<Usage["cost"]> | undefined {
	if (typeof value === "number") return number(value) === null ? undefined : { total: value };
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const cost: Partial<Usage["cost"]> = {};
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
		const amount = number((value as SourceRecord)[key]);
		if (amount !== null) cost[key] = amount;
	}
	return Object.keys(cost).length ? cost : undefined;
}

const METADATA_KEYS = [
	"parent-session",
	"project",
	"host",
	"purpose",
	"agent",
	"omp-version",
	"raw_host",
	"git_branch",
	"role",
	"file_path",
	"inference_parent_id",
	"inference_project",
	"machine",
	"agent_label",
	"labels",
	"entrypoint",
	"display_name",
	"session_name",
	"started_at",
	"ended_at",
	"message_count",
	"user_message_count",
	"file_size",
	"file_mtime",
	"parent_session_id",
	"relationship_type",
	"total_output_tokens",
	"peak_context_tokens",
	"has_total_output_tokens",
	"has_peak_context_tokens",
	"is_automated",
	"tool_failure_signal_count",
	"tool_retry_count",
	"edit_churn_count",
	"consecutive_failure_max",
	"outcome",
	"outcome_confidence",
	"ended_with_role",
	"final_failure_streak",
	"compaction_count",
	"mid_task_compaction_count",
	"context_pressure_max",
	"health_score",
	"health_grade",
	"has_tool_calls",
	"has_context_data",
	"quality_signal_version",
	"short_prompt_count",
	"unstructured_start",
	"missing_success_criteria_count",
	"missing_verification_count",
	"duplicate_prompt_count",
	"no_code_context_count",
	"runaway_tool_loop_count",
	"cwd",
	"source_session_id",
	"source_version",
	"transcript_fidelity",
	"parser_malformed_lines",
	"is_truncated",
	"termination_status",
	"source_url",
	"git_root",
	"git_remote",
	"repository_path",
	"worktree_name",
	"worktree_root_path",
	"worktree_relationship",
	"checkout_state",
	"remote_resolution",
	"agent_type",
	"agent_id",
	"relative_path",
	"assistant_message_count",
	"last_activity_at",
	"fork_session_id",
	"malformed_lines",
	"incomplete_tails",
	"producer_hostname",
	"supervisor_job_id",
	"root_session_id",
	"supervisor_status",
	"initial_model_selector",
	"model_selector",
	"model_selectors",
] as const;

/** Only bounded routing/session facts enter the payload-free stats database. */
export function sessionMetadata(value: unknown): SourceRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const metadata: SourceRecord = {};
	for (const key of METADATA_KEYS) {
		const item = (value as SourceRecord)[key];
		if (typeof item === "string" && item.length) metadata[key] = item.slice(0, 2048);
		else if (typeof item === "number" && Number.isFinite(item)) metadata[key] = item;
		else if (typeof item === "boolean") metadata[key] = item;
		else if ((key === "labels" || key === "model_selectors") && Array.isArray(item)) {
			metadata[key] = item
				.filter((label): label is string => typeof label === "string")
				.slice(0, 64)
				.map(label => label.slice(0, key === "labels" ? 200 : 2048));
		}
	}
	return metadata;
}

export function number(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function tokens(value: unknown): number | null {
	const count = number(value);
	return count !== null && Number.isSafeInteger(count) ? count : null;
}

export interface RequestTokenCounters {
	/** Gateway prompts include cached tokens; transcript inputs do not. */
	prompt?: unknown;
	input?: unknown;
	completion: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	total?: unknown;
	objectType?: unknown;
}

export type RequestTokenLegs = Omit<Usage, "cost"> & { known: boolean };

/** Missing cache counters are zero; only the billable input/output legs establish usage. */
export function requestTokenLegs(counters: RequestTokenCounters): RequestTokenLegs {
	const cacheRead = tokens(counters.cacheRead) ?? 0;
	const cacheWrite = tokens(counters.cacheWrite) ?? 0;
	const total = tokens(counters.total);
	const nonGenerative = counters.objectType === "embedding" || counters.objectType === "rerank";
	const transcript = Object.hasOwn(counters, "input");
	const measuredInput = tokens(transcript ? counters.input : counters.prompt);
	const prompt =
		nonGenerative && (measuredInput === null || measuredInput === 0) && total !== null ? total : measuredInput;
	const measuredOutput = tokens(counters.completion);
	const input = Math.max(0, (prompt ?? 0) - (transcript ? 0 : cacheRead + cacheWrite));
	const output = nonGenerative ? 0 : (measuredOutput ?? 0);
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: total ?? input + output + cacheRead + cacheWrite,
		known: nonGenerative ? prompt !== null : measuredInput !== null && measuredOutput !== null,
	};
}

/** SQLite's nanosecond UTC dates are truncated only for matching, never in the export watermark. */
export function timestamp(value: unknown): number | null {
	if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
	if (typeof value !== "string") return null;
	const date = value
		.replace(" ", "T")
		.replace(/(\.\d{3})\d+/, "$1")
		.replace(/([+-]\d{2})$/, "$1:00");
	const result = Date.parse(/[zZ]$|[+-]\d{2}:\d{2}$/.test(date) ? date : `${date}Z`);
	return Number.isFinite(result) ? result : null;
}

/** Original source charges are stored independently from catalog-derived prices. */
export function serializeSourceCost(cost: Partial<Usage["cost"]> | null | undefined): string | null {
	return cost == null ? null : JSON.stringify(cost);
}

export function parseSourceCost(cost: string | null): Partial<Usage["cost"]> | undefined {
	return cost === null ? undefined : (JSON.parse(cost) as Partial<Usage["cost"]>);
}

/** Legacy observations stored their source charge directly in `cost`. */
export function gatewaySourceCost(request: {
	source_cost: string | null;
	cost_provenance: string | null;
	cost: number | null;
}): string | null {
	return (
		request.source_cost ??
		(request.cost_provenance === null && request.cost !== null ? serializeSourceCost({ total: request.cost }) : null)
	);
}

export function serializePricingUsage(usage: Pick<Usage, "orchestration" | "cttl">): string | null {
	return usage.orchestration === undefined && usage.cttl === undefined
		? null
		: JSON.stringify({ orchestration: usage.orchestration, cttl: usage.cttl });
}

export const REQUEST_PRICING_COLUMNS = [
	"model",
	"provider",
	"route",
	"raw_provider",
	"raw_model",
	"cost_input",
	"cost_output",
	"cost_cache_read",
	"cost_cache_write",
	"cost_total",
	"cost_no_cache_input",
	"cost_unpriced",
	"cost_provenance",
	"pricing_reason",
	"source_cost",
	"pricing_usage",
] as const;

export function requestPricingValues(
	pricing: ResolvedRequestPricing,
	sourceCost: string | null,
	pricingUsage: string | null = null,
): (string | number | null)[] {
	return [
		pricing.model,
		pricing.provider,
		pricing.route,
		pricing.rawProvider,
		pricing.rawModel,
		pricing.cost.input,
		pricing.cost.output,
		pricing.cost.cacheRead,
		pricing.cost.cacheWrite,
		pricing.cost.total,
		pricing.noCacheInputCost,
		pricing.unpriced ? 1 : 0,
		pricing.provenance,
		pricing.reason,
		sourceCost,
		pricingUsage,
	];
}

const MESSAGE_COLUMNS = [
	"session_file",
	"entry_id",
	"folder",
	"api",
	"timestamp",
	"duration",
	"stop_reason",
	"error_message",
	"input_tokens",
	"output_tokens",
	"cache_read_tokens",
	"cache_write_tokens",
	"total_tokens",
	"agent_type",
	"source",
	"estimated",
	"tokens_known",
	"is_model_usage",
	"model_selector",
	"gateway_request_id",
	"gateway_request_ids",
	...REQUEST_PRICING_COLUMNS,
];
const MUTABLE_MESSAGE_COLUMNS = MESSAGE_COLUMNS.filter(column => column !== "session_file" && column !== "entry_id");

export const MESSAGE_INSERT = `INSERT INTO messages (
	${MESSAGE_COLUMNS.join(", ")}, premium_requests, tokens_from_gateway, gateway_status
) VALUES (${MESSAGE_COLUMNS.map(() => "?").join(", ")}, 0, 0, NULL)
ON CONFLICT(session_file, entry_id) DO UPDATE SET
	${MUTABLE_MESSAGE_COLUMNS.map(column => `${column}=excluded.${column}`).join(", ")},
	tokens_from_gateway=0, gateway_status=NULL
WHERE ${MUTABLE_MESSAGE_COLUMNS.map(column => `messages.${column} IS NOT excluded.${column}`).join(" OR ")}
	OR messages.tokens_from_gateway <> 0 OR messages.gateway_status IS NOT NULL`;
