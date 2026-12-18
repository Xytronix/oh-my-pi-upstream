/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Fleet rows in the transcript:
 * - an unfolded agent's children (`omp.agent.tail`, `omp.agent.out`, `omp.agent.acts`),
 *   after its task card row's own;
 * - the thread actions of a job's tool card (`omp.job.acts`: Cancel or Re-run, Fold);
 * - a finished item's receipt (`omp.fleet.receipt`);
 * - a draft sent to an addressed agent (`omp.fleet.sent`: "You → UxDialogs: …").
 *
 * Buttons carry `<act>=<ref>`; nothing under them handles the act, so it reaches the
 * transcript's action handler, which routes it to the tray feed or the composer.
 */
import { type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import { formatElapsed, sanitizeText } from "@oh-my-pi/pi-utils";
import { formatCost } from "../../modes/view-model/overlays/agent-hub-renderer";
import { TRAY_GLYPHS } from "../dock/tray";
import { RunOutput } from "../tools/run";
import { cardExpansion } from "../transcript/expansion";
import { ResultCard, type ResultStatus } from "../transcript/messages/result-card";
import type { AgentThread, FleetSentDetails, Receipt } from "./types";

/** A fleet row's button: `act` is `<act>=<ref>`. */
export interface FleetButton {
	readonly key: string;
	readonly text: string;
	readonly act: string;
	readonly variant?: "primary" | "quiet" | "danger";
	readonly keys?: readonly string[];
}

/** `button` as a small button. */
function fleetButton(button: FleetButton): JSXNode {
	return (
		<button
			key={button.key}
			text={button.text}
			size="sm"
			variant={button.variant}
			keys={button.keys}
			actions={{ click: button.act }}
		/>
	);
}

/** `buttons` as one `row` of small buttons with role `role`; nothing when there are none. */
export function FleetButtons(props: { readonly buttons: readonly FleetButton[]; readonly role: string }): JSXNode {
	return (
		props.buttons.length > 0 && (
			<row key={props.role} role={props.role} gap="xs" align="center">
				{props.buttons.map(fleetButton)}
			</row>
		)
	);
}

/** Agent `id`'s thread actions: View (its own chat), Stop turn while under way, Kill, Fold (Esc). */
export function agentThreadButtons(id: string, live: boolean): FleetButton[] {
	return [
		{ key: "view", text: "View", act: `tray.open=${id}`, variant: "primary" },
		...(live ? [{ key: "stop", text: "Stop turn", act: `tray.stop=${id}` }] : []),
		{ key: "kill", text: "Kill", act: `tray.kill=${id}` },
		{ key: "fold", text: "Fold", act: `agent.fold=${id}`, variant: "quiet", keys: ["escape"] },
	];
}

/** An unfolded agent's children, after the row's own. */
export function AgentThreadNodes(props: { readonly id: string; readonly thread: AgentThread }): JSXNode {
	const { id, thread } = props;
	return [
		thread.tail.length > 0 && (
			<col key="thread-tail" role="omp.agent.tail">
				{thread.tail.map((event, index) => (
					<row key={String(index)} role="omp.agent.ev" state={event.state} gap="xs" align="center">
						<text key="tool" text={event.tool} wrap="none" />
						<text key="text" text={event.text} wrap="none" truncate="end" grow={1} shrink={1} />
						{event.age !== undefined && <elapsed key="age" age={event.age} format="short" />}
					</row>
				))}
			</col>
		),
		thread.out.length > 0 && (
			<col key="thread-out" role="omp.agent.out">
				{thread.out.map((line, index) => (
					<text key={String(index)} text={line} wrap="none" truncate="end" />
				))}
			</col>
		),
		<FleetButtons buttons={agentThreadButtons(id, thread.live)} role="omp.agent.acts" />,
	];
}

/** A job tool card's thread actions: Cancel while it runs, else Re-run; then Fold (Esc). */
export function jobThreadButtons(id: string, live: boolean): FleetButton[] {
	return [
		live
			? { key: "stop", text: "Cancel", act: `tray.stop=${id}` }
			: { key: "retry", text: "Re-run", act: `tray.retry=${id}`, variant: "primary" },
		{ key: "fold", text: "Fold", act: `agent.fold=${id}`, variant: "quiet", keys: ["escape"] },
	];
}

const RECEIPT_VERBS: Readonly<Record<Receipt["status"], string>> = {
	done: "finished",
	failed: "failed",
	stopped: "stopped",
};

/** Longest line a receipt carries; the host ellipsizes it to its width anyway. */
const RECEIPT_LINE_MAX = 240;

/** `text` as a receipt's line: whitespace runs as one space, capped at {@link RECEIPT_LINE_MAX}. */
export function receiptLine(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > RECEIPT_LINE_MAX ? `${line.slice(0, RECEIPT_LINE_MAX - 1)}…` : line;
}

/** What a receipt's head adds after the verb (`+184 −41`, `12m 05s`, `exit 1`, `$0.58`); none when nothing is known. */
function receiptFacts(details: Receipt): string[] {
	const parts: string[] = [];
	if (details.added || details.removed) parts.push(`+${details.added ?? 0} −${details.removed ?? 0}`);
	if (details.durationMs !== undefined && details.durationMs > 0) parts.push(formatElapsed(details.durationMs));
	if (details.exitCode) parts.push(`exit ${details.exitCode}`);
	if (details.cost !== undefined && details.cost > 0) parts.push(formatCost(details.cost));
	return parts;
}

/** `+184 −41 · 12m 05s · exit 1 · $0.58`: what a receipt's head adds after the verb; empty when nothing is known. */
export function receiptMeta(details: Receipt): string {
	return receiptFacts(details).join(" · ");
}

const RESULT_STATUS: Readonly<Record<Receipt["status"], ResultStatus>> = {
	done: "done",
	failed: "failed",
	stopped: "stopped",
};

/** Lines of a job's output a receipt discloses before the rest folds behind its "more lines". */
const OUTPUT_PREVIEW_LINES = 10;

/** The receipt's one-line text: what the terminal and a copy read. */
export function receiptText(details: Receipt): string {
	const meta = receiptMeta(details);
	const head = `${TRAY_GLYPHS[details.status]} ${details.name} ${RECEIPT_VERBS[details.status]}${meta ? ` · ${meta}` : ""}`;
	return details.summary ? `${head}\n${details.summary}` : head;
}

/** The heading discloses the recorded result. Only navigation and retry need separate buttons. */
export function FleetReceipt(props: {
	readonly details: Receipt;
	/** The transcript-wide expansion an agent's result card or a job's output follows (default folded). */
	readonly expanded?: Reactive<boolean>;
	readonly onToggle?: (expanded: boolean) => void;
	/** Recorded job output. An empty string means the job printed nothing; absent means not captured. */
	readonly output?: string;
	/** Whether the agent's chat can be opened through the tray. */
	readonly opens?: Reactive<boolean>;
}): JSXNode {
	const details = props.details;
	const job = details.kind === "job";
	const retry: FleetButton | undefined =
		details.status === "failed"
			? { key: "retry", text: job ? "Re-run" : "Retry", act: `tray.retry=${details.ref}`, variant: "primary" }
			: undefined;
	if (job) {
		const output = props.output;
		const fold = output ? cardExpansion(props.expanded ?? false, props.onToggle) : undefined;
		// Tern promotes a fleet receipt to its own work step. A job already has a disclosure:
		// give it one full-width heading rather than a second status glyph and nested toggle.
		return (
			<row role="omp.job.receipt" propRef={details.ref} gap="xs" align="start">
				<card
					role="omp.job.result"
					variant="bare"
					grow={1}
					shrink={1}
					icon={details.status === "done" ? "check" : "x-circle"}
					tone={details.status === "failed" ? "error" : undefined}
					head={[
						{ t: details.name, s: "strong" },
						{ t: ` ${RECEIPT_VERBS[details.status]}`, s: details.status === "failed" ? "error" : "muted" },
						...(output === "" ? [{ t: " · no output", s: "muted" }] : []),
						...(details.summary ? [{ t: `  ${details.summary}`, s: "dim" }] : []),
					]}
					meta={receiptMeta(details)}
					collapsible={!!fold}
					collapsed={fold ? () => !fold.expanded() : undefined}
					onToggle={fold?.toggle}
				>
					{() =>
						fold?.expanded() &&
						output && <RunOutput output={output} role="omp.wait.output" previewLines={OUTPUT_PREVIEW_LINES} />
					}
				</card>
				{retry && fleetButton(retry)}
			</row>
		);
	}
	return (
		<col
			role="omp.fleet.receipt"
			propRef={details.ref}
			status={details.status}
			gap="xs"
			aria={receiptText(details).replace("\n", ", ")}
		>
			<ResultCard
				name={details.name}
				status={RESULT_STATUS[details.status]}
				facts={details.model ? [sanitizeText(details.model), ...receiptFacts(details)] : receiptFacts(details)}
				report={details.report ?? details.summary}
				expanded={props.expanded ?? false}
				onToggle={props.onToggle}
			/>
			{() => {
				const chat = read(props.opens ?? false);
				if (!chat && !retry) return undefined;
				return (
					<row key="omp.fleet.receipt.acts" role="omp.fleet.receipt.acts" gap="xs" align="center">
						{chat && fleetButton({ key: "chat", text: "Open chat", act: `tray.open=${details.ref}` })}
						{retry && fleetButton(retry)}
					</row>
				);
			}}
		</col>
	);
}

/** A draft sent to an addressed agent. */
export function FleetSent(props: { readonly details: FleetSentDetails }): JSXNode {
	const { ref, text } = props.details;
	return (
		<row role="omp.fleet.sent" propRef={ref} gap="xs" align="baseline">
			<text key="to" role="omp.fleet.sent.to" spans={[{ s: "dim", t: `You → ${ref}:` }]} wrap="none" />
			<text key="text" text={text} wrap="word" grow={1} shrink={1} />
		</row>
	);
}
