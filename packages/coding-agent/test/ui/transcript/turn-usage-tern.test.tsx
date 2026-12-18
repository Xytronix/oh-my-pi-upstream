/** @jsxImportSource @oh-my-pi/pi-tui */
/** A turn's usage as Tern shows it: the request's always-visible line and the turn's hover footer. */
import { beforeAll, describe, expect, it } from "bun:test";
import type { UsageItem } from "../../../src/modes/view-model/overlays/usage-row";
import { UsageRow } from "../../../src/ui/overlays/panels/usage-row";
import { initTheme } from "../../../src/ui/theme/service";
import { formatTurnUsage } from "../../../src/ui/transcript/messages/assistant-message";
import { nativeShell } from "../../helpers/native-shell";

beforeAll(() => {
	initTheme();
});

describe("a turn's usage in Tern", () => {
	it("draws the request's line with Tern's duration and spaced rate", async () => {
		await using ui = await nativeShell();
		ui.shell.transcript.append(() => (
			<UsageRow
				usage={{ input: 370, output: 85, cacheRead: 20_000, cacheWrite: 0 }}
				durationMs={4_430}
				turnElapsedMs={387_400}
				items={
					new Set<UsageItem>(["request.delta", "request.input", "request.output", "request.cache", "request.rate"])
				}
			/>
		));
		const row = ui.node("row");
		expect(row.p.role).toBe("omp.usage.turn");
		const [line, separator, rate] = ui.children(row);
		expect(line!.p.spans).toEqual([{ s: "dim", t: "Δ 6m 27s · in 370 · out 85 · cache 20K" }]);
		// No-break spaces: wrapped normally (inside a tool card), edge spaces would collapse onto the rate.
		expect(separator!.p.spans).toEqual([{ s: "dim", t: "\u00a0·\u00a0" }]);
		expect(rate!.p).toMatchObject({ value: 19.2, unit: "tok/s" });
	});

	it("words the hover footer and its title as Tern's turn tokens", () => {
		expect(
			formatTurnUsage({ elapsedMs: 387_400, input: 19_500, cacheRead: 12_000, output: 500, cost: 0.0213 }),
		).toEqual({
			text: "6m 27s · 20K tok · $0.02 this turn",
			title: "This turn: 6m 27s · 20,000 tokens (19,500 in · 12,000 cached · 500 out) · $0.02",
		});
		expect(formatTurnUsage({ elapsedMs: 12_460, input: 1_000, cacheRead: 0, output: 78, cost: 0 })).toEqual({
			text: "12.4s · 1.1K tok this turn",
			title: "This turn: 12.4s · 1,078 tokens (1,000 in · 78 out)",
		});
	});
});
