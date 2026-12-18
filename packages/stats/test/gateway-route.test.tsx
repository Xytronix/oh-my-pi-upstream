import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { GatewayRoute } from "../src/client/routes/GatewayRoute";
import type { GatewayStats, GatewayTotals } from "../src/shared-types";

type FetchInput = string | URL | Request;
type FetchInit = RequestInit | BunFetchRequestInit;

const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;

function installGlobal(name: string, value: unknown): void {
	originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
}

afterEach(async () => {
	const activeRoot = root;
	if (activeRoot) {
		await act(async () => {
			activeRoot.unmount();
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

const TOTALS: GatewayTotals = {
	totalRequests: 10,
	totalInputTokens: 900,
	totalOutputTokens: 100,
	totalCacheReadTokens: null,
	totalCacheWriteTokens: null,
	totalTokens: 1000,
	totalCost: 3.75,
	unknownTokenRequests: 1,
	linkedRequests: 4,
	retryRequests: 0,
	gatewayOnlyRequests: 3,
	pendingRequests: 1,
	avgLatency: 1200,
	avgUpstreamLatency: 1100,
	unjournaledRequests: 2,
	unjournaledGateway: {
		additive: false,
		totalRequests: 2,
		totalInputTokens: 10,
		totalOutputTokens: 5,
		totalCacheReadTokens: null,
		totalCacheWriteTokens: null,
		totalTokens: 15,
		totalCost: 0.25,
		unknownTokenRequests: 0,
		unpricedRequests: 0,
	},
	linkedCost: 1.5,
	retryCost: null,
	gatewayOnlyCost: 2,
	pendingCost: null,
	clientSideFailureAfterGatewaySuccessRequests: 1,
};

const STATS: GatewayStats = {
	view: "gateway",
	additive: false,
	sourceAttribution: "linked-message-or-retry-message-or-promoted-message-otherwise-gateway",
	totals: TOTALS,
	latency: { samples: 10, p50: 900, p95: 4000 },
	upstreamLatency: { samples: 10, p50: 850, p95: 3900 },
	byClient: [{ ...TOTALS, app: "OMP", userAgent: "omp/18.8.9", virtualKeyName: "OMP" }],
	byVirtualKey: [{ ...TOTALS, virtualKeyName: "OMP" }],
	byProvider: [{ ...TOTALS, provider: "openai" }],
	byModel: [{ ...TOTALS, model: "gpt-5.6-luna", provider: "openai" }],
	byStatus: [{ ...TOTALS, status: "success", stopReason: "stop" }],
	byRequestClass: [{ ...TOTALS, requestClass: "chat" }],
	byOutcome: [],
};

describe("GatewayRoute", () => {
	it("requests the filtered gateway view and labels it as non-additive", async () => {
		const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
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

		const requestedUrls: string[] = [];
		const fetchStub = Object.assign(
			async (input: FetchInput, _init?: FetchInit) => {
				requestedUrls.push(input instanceof Request ? input.url : input.toString());
				return Response.json(STATS);
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchStub);

		const container = domWindow.document.getElementById("root");
		if (!container) throw new Error("Expected test root");
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(<GatewayRoute active range="30d" sources={["gateway"]} route={null} />);
		});
		expect(requestedUrls).toEqual(["/api/stats/gateway?range=30d&source=gateway"]);

		const text = container.textContent ?? "";
		expect(text).toContain("View · not additive");
		expect(text).toContain("Linked and excluded requests are not added to the dashboard totals");
		expect(text).toContain("attributed to Gateway");
		for (const accounting of [
			"Counted under its journal's source",
			"Counted as the Gateway source",
			"Not counted yet",
			"Never counted",
		]) {
			expect(text).toContain(accounting);
		}
		expect(text).toContain("$0.25");
		expect(text).toContain("gpt-5.6-luna");
	});
});
