import { describe, expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/write";
import type { IrcDeliveryReceipt } from "../../../src/irc/irc-types";
import type { ToolResult } from "../../../src/ui/tools/contract";
import { type WriteDetails, writePresenter } from "../../../src/ui/tools/write";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

function spanText(value: unknown): string {
	if (typeof value === "string") return value;
	return Array.isArray(value) ? value.map(span => (typeof span?.t === "string" ? span.t : "")).join("") : "";
}

function messageRows(path: string, content: string, result: ToolResult<WriteDetails>): string[] {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({ id: "irc-receipts", name: "write", presenter: writePresenter, args: { path, content } });
	call.setExpanded(true);
	call.setExecutionStarted();
	call.updateResult(result, false);
	return plainToolRows(call, env, 420);
}

describe("agent:// write receipts", () => {
	test("renders agent broadcasts from structured per-recipient receipts", () => {
		const content = "Please review the change";
		const receipts: IrcDeliveryReceipt[] = [
			{
				to: "worker.raw-a",
				toPeer: { name: "At\u0000las\nScout\u202e", title: "API\t\u001b[31maudit\u001b[0m", route: "omp" },
				outcome: "injected",
			},
			{
				to: "sub_raw-b",
				toPeer: { name: "Birch\u0007\nReviewer", title: "Cross-host\t review", route: "supervisor" },
				outcome: "woken",
			},
			{
				to: "webhook.raw-c",
				toPeer: { name: "Clover", title: "External relay", route: "grok-webhook" },
				outcome: "revived",
			},
			{ to: "legacy.raw-d", outcome: "failed", error: "permission denied" },
		];
		const result: ToolResult<WriteDetails> = {
			content: [{ type: "text", text: "RECEIPT_FALLBACK_SENTINEL" }],
			details: { message: { to: "all", receipts } },
		};
		const rows = messageRows("agent://all", content, result);
		const text = rows.join("\n");
		const head = rows.find(Boolean) ?? "";
		expect(head).toContain("all");
		expect(head).toMatch(/\bbroadcast\b/);
		expect(text).toContain(content);
		expect(text).not.toContain("RECEIPT_FALLBACK_SENTINEL");

		const view = writePresenter.result!(result, { expanded: true, isPartial: false } as never, {
			path: "agent://all",
			content,
		});
		expect(spanText(view?.label)).toContain("all");
		expect(spanText(view?.label)).toMatch(/\bbroadcast\b/);

		const expectedLabels = [
			["worker.raw-a", "At", "las", "Scout", "API audit", "omp"],
			["sub_raw-b", "Birch Reviewer", "Cross-host review", "supervisor"],
			["webhook.raw-c", "Clover", "External relay", "grok-webhook"],
			["legacy.raw-d"],
		];
		for (const [index, receipt] of receipts.entries()) {
			const row = rows.find(line => line.includes(receipt.to));
			if (!row) throw new Error(`expected a receipt for ${receipt.to}`);
			for (const part of expectedLabels[index]!) expect(row).toContain(part);
			expect(row).not.toMatch(CONTROL);
			expect(row).toContain(receipt.outcome);
			if (receipt.error) expect(row).toContain(receipt.error);
		}
	});

	test.each(["snapshot", "receipt", "legacy"] as const)(
		"renders raw-addressed outgoing headers with %s metadata",
		source => {
			const id = "sub_header-12";
			const peer = {
				name: "Hazel\u0000\nReviewer\u202e",
				title: "Release\t\u001b[31maudit\u001b[0m",
				route: "supervisor" as const,
			};
			const body = "The handoff is ready";
			const result: ToolResult<WriteDetails> = {
				content: [{ type: "text", text: "RECEIPT_FALLBACK_SENTINEL" }],
				details: {
					message: {
						to: id,
						...(source === "snapshot" ? { toPeer: peer } : {}),
						receipts: [{ to: id, ...(source === "receipt" ? { toPeer: peer } : {}), outcome: "injected" }],
					},
				},
			};
			const rows = messageRows("agent://unresolved-selector", body, result);
			const view = writePresenter.result!(result, { expanded: true, isPartial: false } as never, {
				path: "agent://unresolved-selector",
				content: body,
			});
			for (const header of [rows.find(Boolean) ?? "", spanText(view?.label)]) {
				expect(header).toContain(id);
				expect(header).toContain("injected");
				expect(header).not.toContain("unresolved-selector");
				expect(header).not.toMatch(CONTROL);
				if (source !== "legacy") {
					expect(header).toContain("Hazel Reviewer");
					expect(header).toContain("Release audit");
					expect(header).toContain("supervisor");
				} else {
					expect(header).not.toMatch(/\[(?:omp|supervisor|grok-webhook)\]/);
				}
			}
			expect(rows.join("\n")).toContain(body);
			expect(rows.join("\n")).not.toContain("RECEIPT_FALLBACK_SENTINEL");
		},
	);
});
