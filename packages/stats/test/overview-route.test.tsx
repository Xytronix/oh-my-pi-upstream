import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { OverviewRoute } from "../src/client/routes/OverviewRoute";
import type { MessageStats, OverviewStats, SourcesStats } from "../src/client/types";

const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;

function installGlobal(name: string, value: unknown): void {
	originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	vi.restoreAllMocks();
	for (const [name, descriptor] of originalGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	originalGlobals.clear();
});

function request(id: number, stopReason: string, errorMessage: string | null): MessageStats {
	return {
		id,
		sessionFile: "/tmp/outcomes.jsonl",
		entryId: `outcome-${id}`,
		folder: "/fixture",
		model: `model-${id}`,
		provider: "coverage-provider",
		api: "openai-responses",
		source: "omp",
		route: "direct",
		timestamp: 1_000,
		duration: 100,
		ttft: 10,
		stopReason,
		errorMessage,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

describe("OverviewRoute request outcomes", () => {
	it("labels errors without text as failed and cancellations with text as aborted", async () => {
		const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
		Object.assign(domWindow.location, { hash: "#/overview?range=24h" });
		installGlobal("window", domWindow);
		installGlobal("document", domWindow.document);
		installGlobal("navigator", domWindow.navigator);
		installGlobal("Node", domWindow.Node);
		installGlobal("Element", domWindow.Element);
		installGlobal("HTMLElement", domWindow.HTMLElement);
		installGlobal("HTMLIFrameElement", domWindow.HTMLIFrameElement);
		installGlobal("SVGElement", domWindow.SVGElement);
		installGlobal(
			"ResizeObserver",
			class {
				observe(): void {}
				disconnect(): void {}
			},
		);
		installGlobal("IS_REACT_ACT_ENVIRONMENT", true);

		const rows: MessageStats[] = [
			{ ...request(1, "error", null), source: "agentsview" },
			request(2, "error", "Provider failed"),
			request(3, "aborted", "Request canceled"),
			request(4, "aborted", null),
			request(5, "stop", null),
		];
		const overview: OverviewStats = {
			overall: {
				totalRequests: 5,
				successfulRequests: 3,
				failedRequests: 2,
				errorRate: 0.4,
				totalInputTokens: 0,
				totalOutputTokens: 0,
				totalCacheReadTokens: 0,
				totalCacheWriteTokens: 0,
				cacheRate: 0,
				cacheSavings: 0,
				totalCost: 0,
				unpricedRequests: 0,
				totalPremiumRequests: 0,
				avgDuration: 100,
				avgTtft: 10,
				avgTokensPerSecond: 0,
				firstTimestamp: 1_000,
				lastTimestamp: 1_000,
			},
			byAgentType: [],
			bySideChannel: [],
			timeSeries: [],
		};
		const sources: SourcesStats = {
			sources: [],
			unjournaledGateway: {
				additive: false,
				totalRequests: 0,
				totalInputTokens: 0,
				totalOutputTokens: 0,
				totalCacheReadTokens: 0,
				totalCacheWriteTokens: 0,
				totalTokens: 0,
				totalCost: 0,
				unknownTokenRequests: 0,
				unpricedRequests: 0,
			},
		};
		const responses: Record<string, unknown> = {
			"/api/stats/overview": overview,
			"/api/stats/sources": sources,
			"/api/stats/recent": rows,
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | URL | Request) => {
					const url = input instanceof Request ? input.url : input.toString();
					const response = responses[url.split("?")[0]!];
					return response === undefined ? new Response("Not Found", { status: 404 }) : Response.json(response);
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
		const container = domWindow.document.getElementById("root");
		if (!container) throw new Error("Expected test root");
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(<OverviewRoute active range="24h" sources={null} route={null} onRequestClick={() => {}} />);
		});
		const badges = [...container.querySelectorAll("tbody tr .badge")];
		expect(badges.map(badge => [badge.textContent, badge.getAttribute("data-tone")])).toEqual([
			["Failed", "bad"],
			["Failed", "bad"],
			["Aborted", "warn"],
			["Aborted", "warn"],
			["OK", "ok"],
		]);
	});
});
