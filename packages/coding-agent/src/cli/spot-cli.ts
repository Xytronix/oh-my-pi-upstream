/**
 * `omp spot`: the attention of the ranker `spotlight.ranker` picks (Stencil
 * Spotlight, the `judge` role, or Spotlight then the judge under `auto`) over
 * the lines of one file (or of text piped on stdin), printed with each line
 * heat-tinted by its score.
 */
import { formatBytes, formatDuration, formatNumber, mixHex } from "@oh-my-pi/pi-utils";
import chalk, { type ChalkInstance } from "@oh-my-pi/pi-utils/chalk";
import { Settings } from "../config/settings";
import { closeDaemonClient } from "../daemon/client";
import { InternalUrlFilesystem } from "../internal-urls/url-filesystem";
import { openStandaloneJudge, type StandaloneJudge } from "../judgment/standalone";
import { createSpotlightClient, spotlightAllowed } from "../spotlight/access";
import { SpotlightError } from "../spotlight/client";
import { shapeProbeFor } from "../spotlight/shape";
import { scorableLines } from "../spotlight/shape/run";
import { JudgeScorer } from "../spotlight/judge-scorer";
import { cfgSpotlightRanker, cfgSpotlightThinking } from "../spotlight/settings";
import { encodeHeat, heatRanks } from "../tools/details/spotlight";
import { decodeText, lines as splitLines, readText, ReadTextError, type ReadText } from "../tools/jfind/text";
import { replaceTabs, truncateToWidth } from "../utils/text-width";

export interface SpotCommandArgs {
	/** File to score; unset or `-` reads stdin. */
	path?: string;
	/** Name the ranker reads the text under (`read <name>`); defaults to the path, or `stdin`. */
	name?: string;
	/** Goal the lines should matter for; unset spots overall importance. */
	query?: string;
	json?: boolean;
}

/** Largest file or stdin read: past it the head is scored, and a note says so. */
const FILE_BYTES = 1024 * 1024;

/**
 * Budget of one ranking. A human is waiting and a failed spot costs a rerun,
 * so a cold service (the client's own 120 s warm-up budget) must fit; a tool
 * call's shaping budget does not apply outside a session.
 */
const RANK_TIMEOUT_MS = 120_000;

/** Cells of the heat bar beside each line's digit. */
const BAR_CELLS = 3;

/** Left-anchored block of 0–7 eighths of a cell. */
const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];

/** Heat bar of each length in eighths, 0 through {@link BAR_CELLS} full cells, space-padded to them. */
const BARS = Array.from({ length: BAR_CELLS * 8 + 1 }, (_, eighths) =>
	`${"█".repeat(eighths >> 3)}${EIGHTHS[eighths & 7]}`.padEnd(BAR_CELLS),
);

/** Minimap ticks, one to eight eighths of a cell tall. */
const TICKS = "▁▂▃▄▅▆▇█";

/** Heat gradient by rank, cold grey → cyan → yellow → red, each stop with its 16-color stand-in. */
const HEAT_STOPS = [
	{ at: 0, hex: "#6e7681", basic: chalk.dim },
	{ at: 0.33, hex: "#4fb3c8", basic: chalk.cyan },
	{ at: 0.67, hex: "#e5c07b", basic: chalk.yellow },
	{ at: 0.89, hex: "#f07050", basic: chalk.red },
	{ at: 1, hex: "#ff3b3b", basic: chalk.redBright },
];

/** Steps of the smooth gradient: ranks round to the nearest. */
const RAMP_STEPS = 32;

/** Style of a heat rank (0 coldest … 1 hottest; null unscored). */
type HeatPaint = (rank: number | null) => ChalkInstance;

/** Color of the heat gradient at rank `t`, blended between its neighboring {@link HEAT_STOPS}. */
function heatHex(t: number): string {
	let i = 1;
	while (i < HEAT_STOPS.length - 1 && t > HEAT_STOPS[i].at) i++;
	const from = HEAT_STOPS[i - 1];
	const to = HEAT_STOPS[i];
	return mixHex(from.hex, to.hex, (t - from.at) / (to.at - from.at));
}

/**
 * Heat styles for this terminal: the gradient in {@link RAMP_STEPS} steps with 256 colors or more; with 16, the basic
 * color of the stop at or below the rank, since the gradient's greys would map to cyan. Unscored lines are faint.
 */
function heatPainter(): HeatPaint {
	if (chalk.level < 2) {
		return rank =>
			rank === null ? chalk.dim : (HEAT_STOPS.findLast(stop => rank >= stop.at) ?? HEAT_STOPS[0]).basic;
	}
	const ramp = Array.from({ length: RAMP_STEPS + 1 }, (_, step) => chalk.hex(heatHex(step / RAMP_STEPS)));
	return rank => (rank === null ? chalk.dim : ramp[Math.round(rank * RAMP_STEPS)]);
}

/**
 * The whole file's heat in at most `width` cells, one run of lines per cell: each cell's tick as tall and as hot as
 * the run's mean rank, stretched so the coldest run sits lowest and the hottest highest. A run with no scored line
 * stays blank.
 */
function minimap(ranks: readonly (number | null)[], width: number, paintOf: HeatPaint): string {
	const cells = Math.min(width, ranks.length);
	const means: (number | null)[] = [];
	let lo = 1;
	let hi = 0;
	for (let cell = 0; cell < cells; cell++) {
		const end = Math.floor(((cell + 1) * ranks.length) / cells);
		let sum = 0;
		let count = 0;
		for (let i = Math.floor((cell * ranks.length) / cells); i < end; i++) {
			const rank = ranks[i];
			if (rank === null) continue;
			sum += rank;
			count++;
		}
		const mean = count ? sum / count : null;
		if (mean !== null) {
			lo = Math.min(lo, mean);
			hi = Math.max(hi, mean);
		}
		means.push(mean);
	}
	let out = "";
	for (const mean of means) {
		if (mean === null) {
			out += " ";
			continue;
		}
		const level = hi > lo ? (mean - lo) / (hi - lo) : mean;
		out += paintOf(level)(TICKS[Math.round(level * (TICKS.length - 1))]);
	}
	return out;
}

/** The scored file, each line after its number, heat digit, heat bar and a `│` rule, tinted by heat. */
function printHeat(source: readonly string[], ranks: readonly (number | null)[], paintOf: HeatPaint): void {
	const width = String(source.length).length;
	// Cut to the terminal on a TTY, past the `NNN d bar │ ` gutter; keep full lines when piped.
	const room = process.stdout.isTTY ? Math.max(1, process.stdout.columns - width - BAR_CELLS - 6) : undefined;
	const rule = chalk.dim("│");
	const out: string[] = [];
	for (let i = 0; i < source.length; i++) {
		const rank = ranks[i];
		const paint = paintOf(rank);
		const text = replaceTabs(source[i]);
		const shown = room === undefined ? text : truncateToWidth(text, room);
		// Digit as `encodeHeat` writes it; the bar from one eighth up, so a scored line never draws blank.
		const mark =
			rank === null
				? `${chalk.dim("·")} ${BARS[0]}`
				: `${chalk.dim(paint(String(Math.round(rank * 9))))} ${paint(BARS[1 + Math.round(rank * (BARS.length - 2))])}`;
		const gutter = `${chalk.dim(String(i + 1).padStart(width))} ${mark} ${rule}`;
		out.push(shown ? `${gutter} ${paint(shown)}` : gutter);
	}
	process.stdout.write(`${out.join("\n")}\n`);
}

/** Why the input could not be scored, phrased for the user. */
function readFailure(label: string, error: ReadTextError): string {
	if (error.kind === "binary") return `${label} is not text`;
	if (error.kind === "empty") return `${label} is empty`;
	return error.message;
}

/** Run `omp spot`: read the file or stdin, rank its lines with `spotlight.ranker`, and print them heat-tinted (or emit JSON). */
export async function runSpotCommand(cmd: SpotCommandArgs): Promise<void> {
	// Unset reads stdin.
	const path = cmd.path === "-" ? undefined : cmd.path;
	if (path === undefined && process.stdin.isTTY) {
		console.error(chalk.red("Error: pass a file to score, or pipe text on stdin"));
		process.exit(1);
	}
	if (path !== undefined && !path.trim()) {
		console.error(chalk.red("Error: path is empty"));
		process.exit(1);
	}
	const label = cmd.name?.trim() || (path ?? "stdin");
	const cwd = process.cwd();
	const settings = await Settings.init({ cwd });
	const ranker = cfgSpotlightRanker.get(settings);
	// `auto` skips a Stencil request policy forbids and goes to the judge; `judge` never builds a Stencil client.
	const useStencil = ranker === "spotlight" || (ranker === "auto" && spotlightAllowed(settings));
	if (ranker === "spotlight" && !useStencil) {
		console.error(
			chalk.red(
				"Error: Spotlight calls are disabled by settings (spotlight.experiment.enabled / models.noSpotlight / models.offline)",
			),
		);
		process.exit(1);
	}
	let read: ReadText;
	try {
		read =
			path === undefined
				? decodeText(await Bun.stdin.bytes(), FILE_BYTES)
				: await readText(new InternalUrlFilesystem({ context: { cwd }, tier: "read" }), path, FILE_BYTES);
	} catch (error) {
		if (!(error instanceof ReadTextError)) throw error;
		console.error(chalk.red(`Error: ${readFailure(label, error)}`));
		process.exit(1);
	}
	const source = splitLines(read.text);
	const query = cmd.query?.trim() ?? "";
	const thinking = cfgSpotlightThinking.get(settings);
	const client = useStencil ? createSpotlightClient(settings, { timeoutMs: RANK_TIMEOUT_MS }) : undefined;
	let standalone: StandaloneJudge | undefined;
	try {
		const { items, align } = scorableLines(source);
		const started = performance.now();
		let ranked: { scores: number[]; model: string; calls: number; inputTokens: number; costUsd: number } | undefined;
		let failure: string | undefined;
		if (client) {
			try {
				const reply = await client.rank({
					state: query ? { task: query, intent: query } : {},
					source: `read ${label}`,
					items,
					questions: { line: shapeProbeFor(query) },
					thinking,
				});
				ranked = {
					scores: reply.scores.line!,
					model: client.model,
					calls: 1,
					inputTokens: reply.inputTokens,
					costUsd: reply.costUsd,
				};
			} catch (error) {
				if (!(error instanceof SpotlightError)) throw error;
				failure = error.message;
			}
		}
		if (!ranked && ranker !== "spotlight") {
			standalone = await openStandaloneJudge(cwd, "spotlight");
			const scorer = new JudgeScorer(standalone.judge, RANK_TIMEOUT_MS);
			const scores = await scorer.score(items, {
				task: query,
				said: "",
				intent: query,
				commands: [],
				source: `read ${label}`,
			});
			const { usage } = scorer;
			if (scores) {
				ranked = {
					scores,
					model: "judge",
					// A refused Spotlight request under `auto` counts too.
					calls: usage.calls + (client ? 1 : 0),
					inputTokens: usage.tokens,
					costUsd: usage.costUsd,
				};
			} else {
				const cause = Object.keys(usage.failureCauses ?? {})[0] ?? "error";
				failure = `${failure ? `${failure}; ` : ""}judge ranking failed (${cause})`;
			}
		}
		if (!ranked) {
			console.error(chalk.red(`Error: ${failure ?? "no ranking"}`));
			process.exitCode = 1;
			return;
		}
		const ms = Math.round(performance.now() - started);
		const scores = align(ranked.scores);
		if (cmd.json) {
			const payload = {
				path: path ?? "-",
				name: label,
				model: ranked.model,
				thinking,
				lines: source.length,
				totalLines: source.length,
				truncated: read.truncated,
				scores,
				heat: encodeHeat(scores),
				usage: { calls: ranked.calls, ms, inputTokens: ranked.inputTokens, costUsd: ranked.costUsd },
			};
			process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
			return;
		}
		if (read.truncated) {
			process.stderr.write(chalk.dim(`note: scored only the first ${formatBytes(read.bytes)} of ${label}\n`));
		}
		const requests = ranked.calls === 1 ? "1 request" : `${ranked.calls} requests`;
		process.stderr.write(
			chalk.dim(
				`spot ${label} · ${source.length} lines · ${ranked.model === "judge" ? "judge" : `${ranked.model}/${thinking}`} · ${requests} · ${formatDuration(ms)} · ${formatNumber(ranked.inputTokens)} tokens · $${ranked.costUsd.toFixed(4)}\n`,
			),
		);
		const ranks = heatRanks(scores);
		const paintOf = heatPainter();
		if (process.stderr.isTTY) process.stderr.write(`${minimap(ranks, process.stderr.columns, paintOf)}\n`);
		printHeat(source, ranks, paintOf);
	} finally {
		client?.close();
		standalone?.close();
		await closeDaemonClient();
	}
}
