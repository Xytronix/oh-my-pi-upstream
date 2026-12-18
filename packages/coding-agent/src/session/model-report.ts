/**
 * What model and effort a session actually ran against what was asked for.
 *
 * One shape for every path that hands work back to a caller: the task
 * `<task-result>`, the eval `agent().wait()` text, workpool items, RPC
 * `get_state.modelReport` and the JSON print-mode `model_report` record. Each
 * hop away from the requested model (usage preflight, auth fallback, retry
 * chain, gateway reroute) is one {@link ModelSwitch}, also persisted as a
 * `model_switch` session entry and emitted as a `model_switch` event.
 */

/** Why a hop left the model that was running. */
export type ModelSwitchKind = "usage" | "auth" | "retry" | "gateway";

/** One hop from the model that was running to another. */
export interface ModelSwitch {
	/** Selector (provider/id) the session left. */
	from: string;
	/** Selector (provider/id) the session moved to. */
	to: string;
	/** Effective effort before the hop. */
	effortFrom?: string;
	/** Effective effort after the hop. */
	effortTo?: string;
	/** Human-readable cause of the hop. */
	reason: string;
	kind: ModelSwitchKind;
}

/** Requested versus served model and effort for one session. */
export interface ModelReport {
	/** Selector as asked, e.g. `@smol:low` or `anthropic/claude-opus-5-5`. */
	requested?: string;
	/** Model (provider/id) that served the session last. */
	ran?: string;
	/** Effective effort of {@link ran}. */
	effort?: string;
	/** Effort the caller asked for explicitly. */
	effortRequested?: string;
	/** Every hop, in order. */
	switches: ModelSwitch[];
	/** Policy findings for the request, e.g. a report-mode violation. */
	policyViolations?: string[];
}

/** Session facts a {@link ModelReport} is built from. */
export interface ModelReportSource {
	requested?: string;
	effortRequested?: string;
	/** Model (provider/id) currently serving the session. */
	ran?: string;
	/** Effective effort currently applied. */
	effort?: string;
	switches: readonly ModelSwitch[];
	policyViolations: readonly string[];
}

/** Build the report from session state; absent facts stay absent. */
export function buildModelReport(source: ModelReportSource): ModelReport {
	return {
		...(source.requested ? { requested: source.requested } : {}),
		...(source.ran ? { ran: source.ran } : {}),
		...(source.effort ? { effort: source.effort } : {}),
		...(source.effortRequested ? { effortRequested: source.effortRequested } : {}),
		switches: source.switches.map(entry => ({ ...entry })),
		...(source.policyViolations.length > 0 ? { policyViolations: [...source.policyViolations] } : {}),
	};
}

/**
 * The model-facing `<model .../>` line. `fallback`, `effort-requested` and
 * `policy` appear only when there was a hop, the effort differs, or a
 * violation was recorded. The fallback chain reads `from -> to: reason; -> to: reason`:
 * the first hop names its origin, later hops continue from the previous target.
 */
export function formatModelReportLine(report: ModelReport): string {
	const fallback = report.switches
		.map((hop, index) => {
			const target = index === 0 ? `${hop.from} -> ${hop.to}` : `-> ${hop.to}`;
			return hop.reason ? `${target}: ${hop.reason}` : target;
		})
		.join("; ");
	const attributes: Array<[string, string | undefined]> = [
		["requested", report.requested],
		["ran", report.ran],
		["effort", report.effort],
		["fallback", fallback],
		["effort-requested", report.effortRequested !== report.effort ? report.effortRequested : undefined],
		["policy", report.policyViolations?.join("; ")],
	];
	// One line, attribute-safe: whitespace runs collapse to a space; `&`, `"` and `<` are escaped.
	// `>` is legal inside a quoted attribute and stays literal so `from -> to` reads as written.
	const rendered = attributes
		.filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== "")
		.map(([name, value]) => {
			const escaped = value
				.replace(/\s+/g, " ")
				.trim()
				.replaceAll("&", "&amp;")
				.replaceAll('"', "&quot;")
				.replaceAll("<", "&lt;");
			return ` ${name}="${escaped}"`;
		})
		.join("");
	return `<model${rendered}/>`;
}

/**
 * The text after `omp: ran ` on the print-mode stderr report:
 * `<ran>:<effort> (requested <requested>; <reason> -> <to>, then ...; effort low->xhigh)`.
 */
export function formatModelReportSummary(report: ModelReport): string {
	const ran = report.ran ?? "unknown model";
	const head = report.effort ? `${ran}:${report.effort}` : ran;
	const details: string[] = [];
	if (report.requested) {
		const level = report.effortRequested;
		details.push(
			`requested ${level && !report.requested.endsWith(`:${level}`) ? `${report.requested}:${level}` : report.requested}`,
		);
	}
	if (report.switches.length > 0) {
		details.push(report.switches.map(hop => `${hop.reason || hop.kind} -> ${hop.to}`).join(", then "));
	}
	if (report.effortRequested !== undefined && report.effortRequested !== report.effort)
		details.push(`effort ${report.effortRequested}->${report.effort ?? "default"}`);
	if (report.policyViolations?.length) details.push(`policy ${report.policyViolations.join("; ")}`);
	return details.length > 0 ? `${head} (${details.join("; ")})` : head;
}
