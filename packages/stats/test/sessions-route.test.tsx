import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EMPTY_LIST_QUERY, type ListScope } from "../src/client/data/session-query";
import { ProjectsRoute } from "../src/client/routes/ProjectsRoute";
import { SessionsRoute } from "../src/client/routes/SessionsRoute";
import { ToolsRoute } from "../src/client/routes/ToolsRoute";
import { SessionDrawer } from "../src/client/ui/SessionDrawer";
import type {
	ModelDashboardStats,
	ToolDashboardStats,
	UnifiedProjectSummary,
	UnifiedSessionDetail,
	UnifiedSessionSummary,
	UnifiedSessionUsage,
} from "../src/client/types";

type FetchInput = string | URL | Request;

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

function mount(hash: string): { container: Element; document: Document } {
	const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
	// The test DOM's location has no hash; the routes read it to build links.
	Object.assign(domWindow.location, { hash });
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
	// React syncs a controlled <select> through `options`, which the test DOM does not implement.
	const elementProto = domWindow.Element.prototype;
	if (!("options" in elementProto)) {
		Object.defineProperty(elementProto, "options", {
			configurable: true,
			get(this: Element) {
				return this.tagName === "SELECT" ? this.querySelectorAll("option") : undefined;
			},
		});
	}
	const container = domWindow.document.getElementById("root");
	if (!container) throw new Error("Expected test root");
	root = createRoot(container as unknown as Element);
	return { container: container as unknown as Element, document: domWindow.document as unknown as Document };
}

/** Answer each request by path; record every requested URL. */
function stubFetch(routes: Record<string, unknown>): string[] {
	const urls: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: FetchInput) => {
				const url = input instanceof Request ? input.url : input.toString();
				urls.push(url);
				const path = url.split("?")[0]!;
				const body = routes[path];
				return body === undefined ? new Response("Not Found", { status: 404 }) : Response.json(body);
			},
			{ preconnect: globalThis.fetch.preconnect },
		),
	);
	return urls;
}

function usage(overrides: Partial<UnifiedSessionUsage> = {}): UnifiedSessionUsage {
	return {
		requests: 12,
		successfulRequests: 10,
		failedRequests: 1,
		abortedRequests: 1,
		totalInputTokens: 1000,
		totalOutputTokens: 500,
		totalCacheReadTokens: 8000,
		totalCacheWriteTokens: 0,
		totalTokens: 9500,
		totalCost: 1.25,
		pricedRequests: 9,
		unpricedRequests: 3,
		freeRequests: 0,
		noUsageRequests: 1,
		estimatedRequests: 0,
		unknownTokenRequests: 0,
		costProvenance: {
			source: 2,
			"catalog-public": 6,
			"catalog-gateway": 0,
			"catalog-free": 0,
			"no-usage": 1,
			"non-billable": 0,
			unpriced: 3,
		},
		...overrides,
	};
}

function session(overrides: Partial<UnifiedSessionSummary> = {}): UnifiedSessionSummary {
	return {
		...usage(),
		id: "01a0-root",
		source: "omp",
		sources: ["omp"],
		origin: "ledger",
		origins: ["ledger", "agentsview"],
		host: "windows",
		agent: "omp",
		agentName: null,
		parentSessionId: null,
		title: "Fix the gateway route",
		project: { id: "git:github.com/x/hybox", name: "hybox", cwd: "C:/src/hybox", gitRoot: null, gitRemote: null },
		startedAt: 1_000,
		endedAt: 61_000,
		duration: 60_000,
		lastActivityAt: 61_000,
		models: ["claude-opus-5-5", "gpt-6-luna"],
		providers: ["anthropic", "openai"],
		routes: ["bifrost→team-gateway"],
		toolCalls: 40,
		toolErrors: 4,
		outcome: "completed",
		health: { score: 82, grade: "B" },
		agentsView: null,
		metadata: {},
		...overrides,
	};
}

const SCOPE: ListScope = { range: "30d", sources: null, route: "bifrost→team-gateway", host: "windows" };
const MODELS: ModelDashboardStats = { byModel: [], modelSeries: [], modelPerformanceSeries: [] };

describe("SessionsRoute", () => {
	it("requests the filtered page and renders sessions with cost markers, routes and outcome", async () => {
		const { container } = mount("#/sessions?range=30d");
		const urls = stubFetch({
			"/api/stats/sessions": { items: [session()], total: 51, limit: 50, offset: 0, hasMore: true },
			"/api/stats/projects": { items: [], total: 0, limit: 200, offset: 0, hasMore: false },
			"/api/stats/model-dashboard": MODELS,
		});
		const opened: string[] = [];
		await act(async () => {
			root?.render(
				<SessionsRoute
					active
					scope={SCOPE}
					list={{ ...EMPTY_LIST_QUERY, tool: "bash", sort: "cost" }}
					onListChange={() => {}}
					selectedSessionId={null}
					onOpenSession={id => opened.push(id)}
				/>,
			);
		});
		const arrow = encodeURIComponent("bifrost→team-gateway");
		expect(urls).toContain(
			`/api/stats/sessions?range=30d&route=${arrow}&host=windows&tool=bash&sort=cost&order=desc&limit=50&offset=0`,
		);
		const text = container.textContent ?? "";
		expect(text).toContain("Fix the gateway route");
		expect(text).toContain("windows · omp · hybox");
		expect(text).toContain("$1.25");
		expect(text).toContain("+3 unpriced");
		expect(text).toContain("1 no-usage");
		expect(text).toContain("bifrost → team-gateway");
		expect(text).toContain("claude-opus-5-5 +1");
		expect(text).toContain("completed");
		expect(text).toContain("51 sessions that called bash");
		expect(text).toContain("1–50 of 51 sessions");

		const row = container.querySelector("tbody tr") as HTMLElement | null;
		await act(async () => {
			row?.click();
		});
		expect(opened).toEqual(["01a0-root"]);
	});

	it("shows a cache-heavy Claude session's total prompt under its tokens, counting each cache bucket once", async () => {
		const { container } = mount("#/sessions?range=30d");
		const claude = session({
			totalInputTokens: 2,
			totalCacheReadTokens: 151_640,
			totalCacheWriteTokens: 2_827,
			totalOutputTokens: 500,
			totalTokens: 154_969,
		});
		stubFetch({
			"/api/stats/sessions": { items: [claude], total: 1, limit: 50, offset: 0, hasMore: false },
			"/api/stats/projects": { items: [], total: 0, limit: 200, offset: 0, hasMore: false },
			"/api/stats/model-dashboard": MODELS,
		});
		await act(async () => {
			root?.render(
				<SessionsRoute
					active
					scope={SCOPE}
					list={EMPTY_LIST_QUERY}
					onListChange={() => {}}
					selectedSessionId={null}
					onOpenSession={() => {}}
				/>,
			);
		});
		const text = container.textContent ?? "";
		expect(text).toContain("155K");
		expect(text).toContain("154K prompt");
		const titles = [...container.querySelectorAll("[title]")].map(el => el.getAttribute("title"));
		expect(titles).toContain("Total prompt 154,469 = uncached input 2 + cache read 151,640 + cache write 2,827");
	});
});

describe("ProjectsRoute", () => {
	it("lists canonical projects across hosts with top models and links to their sessions", async () => {
		const { container } = mount("#/projects?range=30d");
		const project: UnifiedProjectSummary = {
			...usage({ unpricedRequests: 0, noUsageRequests: 0, totalCost: 22.5 }),
			project: {
				id: "git:github.com/x/hybox",
				name: "hybox",
				cwd: null,
				gitRoot: null,
				gitRemote: "https://github.com/x/hybox.git",
			},
			sessions: 193,
			rootSessions: 150,
			subagentSessions: 43,
			hosts: ["farm", "local"],
			cwds: ["/srv/hybox", "/tmp/hybox"],
			gitRoots: [],
			sources: ["omp"],
			agents: ["omp"],
			models: ["a", "b", "c", "d"],
			topModels: [
				{ model: "gpt-6-luna", requests: 900 },
				{ model: "claude-opus-5-5", requests: 300 },
				{ model: "drex-latest", requests: 20 },
			],
			providers: ["openai"],
			routes: ["direct"],
			startedAt: 1_000,
			endedAt: 2_000,
			duration: 1_000,
			toolCalls: 10,
			toolErrors: 1,
		};
		const urls = stubFetch({
			"/api/stats/projects": { items: [project], total: 1, limit: 50, offset: 0, hasMore: false },
		});
		await act(async () => {
			root?.render(
				<ProjectsRoute
					active
					scope={{ ...SCOPE, route: null, host: null }}
					list={EMPTY_LIST_QUERY}
					onListChange={() => {}}
					sessionsHref={id => `#/sessions?project=${encodeURIComponent(id)}`}
				/>,
			);
		});
		expect(urls).toEqual(["/api/stats/projects?range=30d&sort=cost&order=desc&limit=50&offset=0"]);
		const text = container.textContent ?? "";
		expect(text).toContain("hybox");
		expect(text).toContain("github.com/x/hybox");
		expect(text).toContain("farm");
		expect(text).toContain("local");
		expect(text).toContain("43 subagent");
		expect(text).toContain("gpt-6-luna");
		expect(text).toContain("+2 more");
		expect(text).toContain("$22.50");
		const link = container.querySelector("a.projects-link");
		expect(link?.getAttribute("href")).toBe("#/sessions?project=git%3Agithub.com%2Fx%2Fhybox");
	});
});

describe("SessionDrawer", () => {
	it("shows the subagent tree, priced and unpriced requests, tools and non-additive gateway rows", async () => {
		const { document } = mount("#/sessions?range=30d");
		const child = session({
			id: "01a0-child",
			parentSessionId: "01a0-root",
			title: "Scout the repo",
			agentName: "scout",
		});
		const detail: UnifiedSessionDetail = {
			session: session(),
			subagentTree: { session: session(), children: [{ session: child, children: [] }] },
			cycleSessionIds: [],
			requests: {
				items: [
					{
						id: 7,
						entryId: "e1",
						source: "omp",
						timestamp: 5_000,
						duration: 1200,
						ttft: 300,
						model: "drex-latest",
						modelSelector: "bifrost/drex/drex-latest",
						provider: "Drex",
						route: "bifrost→team-gateway",
						agentType: "main",
						serviceTier: null,
						stopReason: "stop",
						estimated: false,
						tokensKnown: true,
						totalInputTokens: 10,
						totalOutputTokens: 5,
						totalCacheReadTokens: 0,
						totalCacheWriteTokens: 0,
						totalTokens: 15,
						totalCost: 0,
						costProvenance: "unpriced",
						pricingReason: "No exact priced catalog model",
						unpriced: true,
						gatewayRequestIds: ["g1"],
					},
				],
				total: 1,
				limit: 50,
				offset: 0,
				hasMore: false,
			},
			tools: [{ tool: "bash", calls: 20, errors: 4, pending: 1, duration: 4000 }],
			gateway: {
				additive: false,
				items: [
					{
						id: "g1",
						additive: false,
						timestamp: 5_000,
						source: "omp",
						model: "drex-latest",
						provider: "Drex",
						route: "bifrost→team-gateway",
						status: "success",
						stopReason: null,
						accountingStatus: "linked",
						requestClass: "chat",
						linkedMessageId: 7,
						retryMessageId: null,
						promotedMessageId: null,
						sessionId: "01a0-root",
						parentSessionId: null,
						host: "windows",
						agentName: null,
						project: null,
						purpose: null,
						inputTokens: 10,
						outputTokens: 5,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 15,
						cost: null,
						latency: 1500,
						upstreamLatency: 1400,
						retries: 0,
						fallbackIndex: null,
					},
				],
				total: 1,
				limit: 50,
				offset: 0,
				hasMore: false,
			},
		};
		const urls = stubFetch({ "/api/stats/sessions/01a0-root": detail });
		const opened: string[] = [];
		const requests: number[] = [];
		await act(async () => {
			root?.render(
				<SessionDrawer
					id="01a0-root"
					scope={SCOPE}
					onClose={() => {}}
					onOpenSession={id => opened.push(id)}
					onRequestClick={id => requests.push(id)}
				/>,
			);
		});
		const arrow = encodeURIComponent("bifrost→team-gateway");
		expect(urls).toEqual([
			`/api/stats/sessions/01a0-root?range=all&route=${arrow}&requestLimit=25&requestOffset=0&gatewayLimit=25&gatewayOffset=0`,
		]);
		const text = document.body.textContent ?? "";
		expect(text).toContain("Fix the gateway route");
		expect(text).toContain("Scout the repo");
		expect(text).toContain("omp · scout");
		expect(text).toContain("bifrost/drex/drex-latest");
		expect(text).toContain("N/A");
		expect(text).toContain("Unpriced");
		expect(text).toContain("bash");
		expect(text).toContain("20.0%");
		expect(text).toContain("not additive");
		expect(text).toContain("Linked");
		expect(text).toContain("follow the source and route filters");
		const badge = document.querySelector(".provenance");
		expect(badge?.getAttribute("title")).toContain("Reason: No exact priced catalog model");
		// Total prompt = uncached input 1,000 + cache read 8,000 + cache write 0; output is separate.
		const promptStat = [...document.querySelectorAll(".stat")].find(
			stat => stat.querySelector(".stat-label")?.textContent === "Total prompt",
		);
		expect(promptStat?.querySelector(".stat-value")?.textContent).toBe("9K");
		expect(promptStat?.textContent).toContain("1K uncached");
		expect(promptStat?.getAttribute("title")).toBe("Uncached input + cache reads + cache writes (output excluded)");
		expect(text).toContain("10 prompt");
		const titles = [...document.querySelectorAll("[title]")].map(el => el.getAttribute("title"));
		expect(titles).toContain("Total prompt 10 = uncached input 10 + cache read 0 + cache write 0 · output 5");

		const childRow = [...document.querySelectorAll<HTMLElement>(".session-tree-row")].find(row =>
			(row.textContent ?? "").includes("Scout the repo"),
		);
		await act(async () => {
			childRow?.click();
		});
		expect(opened).toEqual(["01a0-child"]);
	});
});

describe("ToolsRoute", () => {
	it("links tool errors per model to the sessions where they happened", async () => {
		const { container } = mount("#/tools?range=7d&host=farm");
		const base = {
			calls: 50,
			errors: 5,
			argsChars: 100,
			resultChars: 200,
			totalTokensShare: 10,
			outputTokensShare: 5,
			costShare: 0.1,
			unpricedRequestsShare: 0,
			lastUsed: 1_000,
		};
		const stats: ToolDashboardStats = {
			byTool: [{ ...base, tool: "bash" }],
			byToolModel: [{ ...base, tool: "bash", model: "gpt-6-luna", provider: "openai" }],
			series: [],
		};
		const urls = stubFetch({ "/api/stats/tools": stats });
		await act(async () => {
			root?.render(<ToolsRoute active range="7d" sources={null} route="direct" />);
		});
		expect(urls).toEqual(["/api/stats/tools?range=7d&route=direct"]);
		const hrefs = [...container.querySelectorAll("a.tools-errors-link")].map(link => link.getAttribute("href"));
		expect(hrefs).toContain("#/sessions?range=7d&host=farm&tool=bash&sort=toolErrors&order=desc");
		expect(hrefs).toContain(
			"#/sessions?range=7d&host=farm&provider=openai&model=gpt-6-luna&tool=bash&sort=toolErrors&order=desc",
		);
	});
});
