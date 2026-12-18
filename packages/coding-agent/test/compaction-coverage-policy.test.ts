import { afterEach, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { JudgmentRequest } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../src/config/settings";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { appendCoverageNote, extractUserRequests } from "../src/session/compaction-coverage";
import type { ModelRegistry } from "../src/config/model-registry";

const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });
const assistant = (text: string): AgentMessage =>
	({ role: "assistant", content: [{ type: "text", text }], timestamp: 1 }) as AgentMessage;
afterEach(() => vi.restoreAllMocks());
function fixture(
	messages: AgentMessage[],
	options: { active?: number; covered?: number; constraint?: number; onRequest?: () => void } = {},
) {
	const requests: JudgmentRequest[] = [];
	const resolver = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (url, init) => {
			expect(String(url)).toEndWith("/v1/systemone");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer native-key");
			const request = JSON.parse(String(init?.body)) as JudgmentRequest & { model: string };
			expect(request.model).toBe("jev-latest");
			requests.push(request);
			options.onRequest?.();
			return Response.json({
				model: "jev-1.13.0",
				answers: Object.fromEntries(
					Object.keys(request.questions).map(id => [
						id,
						{
							type: "noul",
							noul: id.startsWith("active")
								? (options.active ?? 0.95)
								: id.startsWith("constraint")
									? (options.constraint ?? 0.95)
									: (options.covered ?? 0.1),
						},
					]),
				),
				usage: { input_tokens: 10, output_tokens: 1 },
			});
		}),
	);
	return {
		requests,
		resolver,
		deps: {
			settings: Settings.isolated({
				"compaction.coverageCheck": true,
				modelRoles: { judge: "typesafe/jev-latest" },
			}),
			registry: {
				authStorage: {
					credentials: { list: () => [{ id: 1 }] },
					keys: { source: () => ({ kind: "api_key" }), resolver: () => "native-key" },
				},
				getAvailable: () => [getBundledModel("typesafe", "jev-latest")!],
				getApiKey: async () => "native-key",
				resolver: () => "native-key",
				resolveModelHeaders: async () => undefined,
			} as unknown as ModelRegistry,
			messages,
		},
	};
}
it("retains short prohibitions and version constraints", () => {
	const constraints = ["Do not deploy.", "Use Node 18.", "Do not touch migrations."];
	expect(extractUserRequests(constraints.map(user))).toEqual(constraints);
});
it("does not silently omit requests from the middle of a conversation", () => {
	const requests = Array.from(
		{ length: 30 },
		(_, n) => `Requirement ${n}: preserve this constraint while changing the implementation.`,
	);
	expect(extractUserRequests(requests.map(user))).toEqual(requests);
});
it("keeps code fences and exact identifiers in request evidence", () => {
	const text = "Use this exact setting:\n```yaml\nnode: 18\ndeploy: false\n```";
	expect(extractUserRequests([user(text)])[0]).toBe(text);
});
it("does not restore a completed one-off request as new work", async () => {
	const request = "Run the complete integration suite and report the results.";
	const { deps } = fixture([user(request), assistant("The integration suite completed successfully.")], {
		active: 0.05,
		constraint: 0.05,
	});
	expect(await appendCoverageNote("Tests completed.", deps)).toBe("Tests completed.");
});
it("includes later retained instructions when checking superseded requirements", async () => {
	const earlier = user("Use Node 18 for every package in this repository.");
	const later = user("Replace the earlier Node 18 requirement with Node 22.");
	const { deps, requests } = fixture([earlier], { active: 0.05 });
	const summary = "Current target: Node 22.";
	expect(await appendCoverageNote(summary, { ...deps, currentMessages: [earlier, later] })).toBe(summary);
	expect(JSON.stringify(requests[0]?.state)).toContain("Replace the earlier Node 18 requirement");
});
it("quotes uncertain enduring constraints without declaring they still apply", async () => {
	const text = "Do not alter the production database migration history.";
	const { deps } = fixture([user(text)], { active: 0.5 });
	const result = await appendCoverageNote("Work in progress.", deps);
	expect(result).toContain(text);
	expect(result).toContain("Applicability uncertain");
	expect(result).not.toContain("They still apply.");
	expect(result).toContain("historical user quotes");
});
it("bounds appended output without truncating a user instruction halfway", async () => {
	const messages = Array.from({ length: 12 }, (_, n) =>
		user(`Constraint ${n}: ${"retain carefully ".repeat(70)}END-${n}`),
	);
	const { deps } = fixture(messages);
	const result = await appendCoverageNote("Summary.", deps);
	expect(result.length - "Summary.".length).toBeLessThanOrEqual(6004);
	expect(result).toContain("omitted by the output budget");
});
it("input budget overflow skips the check instead of silently sampling", async () => {
	const { deps, resolver } = fixture(
		Array.from({ length: 150 }, (_, n) =>
			user(`Constraint ${n}: preserve this important instruction at every step.`),
		),
	);
	expect(await appendCoverageNote("Summary.", deps)).toBe("Summary.");
	expect(resolver).not.toHaveBeenCalled();
});
it("does not swallow caller cancellation", async () => {
	const { deps } = fixture([user("Preserve this important requirement while implementing the feature.")]);
	await expect(
		appendCoverageNote("Summary.", { ...deps, signal: AbortSignal.abort(new Error("user cancelled")) }),
	).rejects.toThrow("user cancelled");
});
it("invalid probability values cannot manufacture a missing requirement", async () => {
	const { deps } = fixture([user("Preserve this important requirement while implementing the feature.")], {
		covered: -1,
	});
	expect(await appendCoverageNote("Summary.", deps)).toBe("Summary.");
});

it("discards coverage advice when retained history changes while the judge is running", async () => {
	const initial = [user("Do not deploy to production without another review.")];
	let current = initial;
	const { deps } = fixture(initial, {
		onRequest: () => {
			current = [...initial, user("Cancel this task; no additional work is needed.")];
		},
	});
	expect(
		await appendCoverageNote("Summary.", { ...deps, currentMessages: initial, getCurrentMessages: () => current }),
	).toBe("Summary.");
});
it("does not transmit oversized complete evidence", async () => {
	const { deps, resolver } = fixture([user("A".repeat(200_001))]);
	expect(await appendCoverageNote("Summary.", deps)).toBe("Summary.");
	expect(resolver).not.toHaveBeenCalled();
});
it("redacts credentials before including historical quotes", async () => {
	const { deps, requests } = fixture([
		user("Never log the AWS credential AKIAABCDEFGHIJKLMNOP in application traces."),
	]);
	const result = await appendCoverageNote("Summary.", deps);
	expect(JSON.stringify(requests)).not.toContain("AKIAABCDEFGHIJKLMNOP");
	expect(result).not.toContain("AKIAABCDEFGHIJKLMNOP");
	expect(result).toContain("Never log the AWS credential");
});
