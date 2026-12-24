/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The Agent Hub's transcript viewer: the agent's meta (status, kind, model)
 * and Close, its transcript, a send failure, the message draft (revive or
 * steer the agent; advisors are read-only), its progress and the key hints.
 *
 * The terminal fills the screen (`styles/panels/agent-transcript-viewer.ts`):
 * rules around the header and the footer, the transcript scrolled between
 * them (j/k, g/G, PgUp/PgDn, the wheel) and following its end.
 */
import { For, type JSXNode, untrack } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import { sanitizeErrorLine } from "../../../modes/view-model/chrome/error-block";
import { agentInputIsProtocol, agentInputLabel, agentInputPreview } from "../../../session/transcript/internal-message";
import { textContent } from "../../../session/transcript/transcript-entry";
import { usageItems } from "../../../modes/settings";
import { formatContextUsage } from "../../status/format";
import "../../styles/panels/agent-transcript-viewer";
import { AssistantMessageBlock } from "../../transcript/messages/assistant-message";
import { ParentIrcMessage } from "../../transcript/messages/async-cards";
import { TranscriptBlocks } from "../../transcript/messages/panel";
import { IdleCompactionMarker } from "../../transcript/messages/markers";
import { BranchSummaryBlock, CompactionSummaryBlock, HandoffSummaryBlock } from "../../transcript/messages/summaries";
import { SyntheticMessage, UserMessage } from "../../transcript/messages/user-message";
import { ToolBlock } from "../../transcript/tool-block";
import type { ExternalAgentExecution } from "../../../registry/agent-hub-types";
import { executionModel } from "../pickers/agent-hub-model";
import type { AgentTranscriptViewerModel, ViewerAgentStatus, ViewerBlock } from "./agent-transcript-viewer-model";
import { applyEdit, EscCloseButton, Hints, type KeyHint } from "./common";
import { actionKbd } from "../../keys/hints";

/** Width native terminals truncate notices at themselves (within the native truncate's range). */
const NATIVE_LINE_WIDTH = 0x7fff_ffff;
const SEP = " · ";

export const STATUS_TONE: Readonly<Record<ViewerAgentStatus, TspTone>> = {
	running: "success",
	idle: "accent",
	parked: "muted",
	aborted: "error",
};

/** One transcript block as the viewer draws it. */
export function Block(props: { readonly model: AgentTranscriptViewerModel; readonly block: ViewerBlock }): JSXNode {
	const { model, block } = props;
	// The session's transcript controls: shown (and run) as on the session's own blocks.
	const actions = model.deps.actions;
	switch (block.kind) {
		case "user": {
			if (block.agentInput) {
				const symbols = currentTheme().symbols;
				const label = agentInputLabel(block.agentInput, {
					back: symbols.symbol("nav.back"),
					dot: symbols.symbol("sep.dot"),
				});
				const preview = agentInputPreview(block.agentInput);
				const protocol = agentInputIsProtocol(block.agentInput);
				return (
					<SyntheticMessage
						richText={protocol ? [textContent(block.agentInput.content)] : block.richText}
						label={label}
						{...(preview ? { preview } : {})}
						raw={protocol}
						obfuscator={model.deps.obfuscator}
						expanded={model.expanded}
					/>
				);
			}
			return block.synthetic ? (
				<SyntheticMessage richText={block.richText} expanded={model.expanded} obfuscator={model.deps.obfuscator} />
			) : (
				<UserMessage
					model={{
						richText: block.richText,
						images: block.images,
						liveSteered: block.liveSteered,
						timestamp: block.timestamp,
						hour12: model.deps.hour12,
						actions: actions !== undefined,
						onAction: act => actions?.prompt(act, block),
					}}
				/>
			);
		}
		case "parentIrc":
			return (
				<ParentIrcMessage
					parentIrc={block.parentIrc}
					timestamp={block.timestamp}
					expanded={model.expanded}
					obfuscator={model.deps.obfuscator}
				/>
			);
		case "assistant":
			return (
				<AssistantMessageBlock
					model={{
						message: block.message,
						obfuscator: model.deps.obfuscator,
						finalized: true,
						expandThinking: model.expanded,
						turnUsage: block.usage,
						usageItems: model.deps.settings ? usageItems(model.deps.settings) : undefined,
						actions: actions !== undefined,
						onAction: (act, copyText) => actions?.reply(act, block.message, copyText),
					}}
				/>
			);
		case "tool":
			return <ToolBlock call={block.call} />;
		case "compaction":
			return (
				<CompactionSummaryBlock
					message={block}
					frameCount={block.frameCount}
					expanded={model.expanded}
					obfuscator={model.deps.obfuscator}
				/>
			);
		case "handoff":
			return (
				<HandoffSummaryBlock content={block.content} expanded={model.expanded} obfuscator={model.deps.obfuscator} />
			);
		case "compactionMarker":
			return <IdleCompactionMarker info={block.info} />;
		case "branch":
			return (
				<BranchSummaryBlock summary={block.summary} expanded={model.expanded} obfuscator={model.deps.obfuscator} />
			);
	}
}

/**
 * The stats row: context use as a bar, then tools, cost and the actual run timing
 * (a live run clocks from its start; a settled run stays frozen at its span).
 */
function Stats(props: { readonly model: AgentTranscriptViewerModel }): JSXNode {
	const progress = props.model.progress();
	const runtime = props.model.presentation()?.runtime;
	if (!progress && !runtime) return null;
	const windowed = !!progress?.contextTokens && progress.contextTokens > 0 && !!progress.contextWindow;
	const spans: TspSpan[] = [];
	const push = (span: TspSpan) => {
		if (spans.length > 0) spans.push({ s: "dim", t: SEP });
		spans.push(span);
	};
	if (progress && progress.toolCount > 0)
		push({
			s: "dim",
			t: `${formatNumber(progress.toolCount)} ${currentTheme().symbols.symbol("icon.extensionTool")}`,
		});
	if (progress?.contextTokens && progress.contextTokens > 0 && !windowed)
		push({ s: "dim", t: formatNumber(progress.contextTokens) });
	if (progress && progress.cost > 0) push({ s: "statusLineCost", t: `$${progress.cost.toFixed(2)}` });
	if (!windowed && spans.length === 0 && !runtime) return null;
	const fraction = windowed ? progress!.contextTokens! / progress!.contextWindow! : 0;
	return (
		<row key="stats" gap="md" align="center">
			{windowed && (
				<progress
					value={Math.min(1, fraction)}
					label={formatContextUsage(fraction * 100, progress!.contextWindow!, progress!.contextTokens!)}
					max={{ w: "24ch" }}
				/>
			)}
			{spans.length > 0 && <text spans={spans} truncate="end" />}
			{runtime &&
				(runtime.live ? (
					<elapsed age={runtime.ms} format="short" />
				) : (
					<elapsed age={runtime.ms} stopped={runtime.ms} format="short" />
				))}
			{runtime && <text spans={[{ s: "dim", t: runtime.live ? "elapsed" : "ran" }]} />}
		</row>
	);
}

/** `SUPERVISOR` plus the model and effort a Supervisor job actually ran, its backend status and connection. */
function executionSpans(execution: ExternalAgentExecution): TspSpan[] {
	const spans: TspSpan[] = [{ s: "accent", t: "SUPERVISOR" }];
	const model = executionModel(execution);
	if (model) {
		spans.push({ s: "dim", t: SEP });
		if (model.fallback) spans.push({ s: "warning", t: "fallback → " });
		spans.push({ s: "muted", t: model.text });
		if (model.level) spans.push({ s: "dim", t: " " }, { s: model.levelColor ?? "muted", t: model.level });
	}
	if (execution.status && execution.status !== "running" && execution.status !== "done") {
		const failed = execution.status === "error" || execution.status === "timed_out";
		spans.push({ s: "dim", t: SEP }, { s: failed ? "error" : "muted", t: execution.status.replaceAll("_", " ") });
	}
	if (execution.connection === "disconnected") spans.push({ s: "dim", t: SEP }, { s: "warning", t: "disconnected" });
	return spans;
}

export function AgentTranscriptViewer(props: { readonly model: AgentTranscriptViewerModel }): JSXNode {
	const { model } = props;
	const id = model.deps.agentId;
	const transcript = (
		<col key="transcript" grow={1}>
			<TranscriptBlocks>
				<For each={model.blocks}>{block => <Block model={model} block={block} />}</For>
			</TranscriptBlocks>
		</col>
	);
	const editor = (
		<editor
			key="input"
			text={() => (model.rev(), model.draft.text)}
			cursor={() => (model.rev(), model.draft.cursor)}
			maxLines={4}
			sendable={false}
			readonly={() => (model.rev(), !model.editable)}
			onEdit={event => {
				const next = applyEdit(model.draft, event);
				if (!next) return;
				model.draft = next;
				model.touch();
			}}
		/>
	);
	const field = <col role="omp.field">{editor}</col>;
	/**
	 * Once shown, the composer stays mounted (read-only after sending is revoked and the draft is gone):
	 * it holds keyboard focus, and a detached focus would strand Esc and the transcript keys.
	 */
	let composerShown = false;
	/** A part of the card rebuilt whenever the model changes. */
	const part = (build: () => JSXNode) => () => {
		model.rev();
		return untrack(build);
	};
	return (
		<card
			role="omp.hub.transcript"
			head={[
				{ s: "accent", t: "Agent Hub" },
				{ s: "dim", t: ` ${SEP} ` },
				{ s: "accent", t: id },
			]}
			term={() => ({ model, rev: model.rev() })}
			onKey={key => model.key(key.id, key.text)}
			onAction={act => {
				if (act === "close") model.escape();
			}}
		>
			{part(() => {
				const ref = model.ref();
				const view = model.presentation();
				const execution = ref?.execution;
				const kindTag = ref ? (ref.parentId ? `${ref.kind} ${SEP} of ${ref.parentId}` : ref.kind) : "";
				return (
					<row key="top" gap="md" align="center">
						{ref && view ? (
							<row key="meta" gap="sm" align="center" grow={1} min={{ w: 0 }}>
								<text
									spans={[
										{ s: "strong", t: view.primary },
										...(view.secondary ? [{ s: "dim", t: view.secondary }] : []),
									]}
									truncate="end"
								/>
								<badge text={view.state.label} tone={STATUS_TONE[view.state.status]} />
								<text
									spans={[{ s: "dim", t: view.route ? `${view.route} ${SEP} ${kindTag}` : kindTag }]}
									truncate="end"
								/>
								{view.title && <text spans={[{ s: "muted", t: view.title }]} truncate="end" />}
								{execution ? (
									<text spans={executionSpans(execution)} truncate="end" />
								) : (
									model.model && <text spans={[{ s: "muted", t: model.model }]} truncate="end" />
								)}
							</row>
						) : (
							<spacer grow={1} />
						)}
						<EscCloseButton />
					</row>
				);
			})}
			{() =>
				model.blocks().length > 0
					? transcript
					: part(() => (
							<text
								key="placeholder"
								spans={[{ s: "dim", t: sanitizeErrorLine(model.placeholder(), NATIVE_LINE_WIDTH) }]}
								wrap="word"
							/>
						))
			}
			{part(() => {
				const notice = model.shownNotice();
				const delivered = model.deliveredNotice();
				if (delivered) return <text key="notice" text={delivered} tone="success" truncate="end" />;
				return (
					notice && (
						<text key="notice" text={sanitizeErrorLine(notice, NATIVE_LINE_WIDTH)} tone="error" truncate="end" />
					)
				);
			})}
			{part(() => {
				if (model.editable) composerShown = true;
				return composerShown && field;
			})}
			{part(() => (
				<Stats model={model} />
			))}
			{part(() => {
				const hints: KeyHint[] = [];
				if (model.sendable)
					hints.push({
						keys: actionKbd("tui.input.submit", "enter"),
						label: model.external ? "steer owned job" : "send",
					});
				else if (model.editable) hints.push({ keys: ["escape"], label: "discard draft" });
				hints.push({ keys: (model.deps.expandKeys[0] ?? "ctrl+o").split("+"), label: "expand" });
				return <Hints hints={hints} />;
			})}
		</card>
	);
}
