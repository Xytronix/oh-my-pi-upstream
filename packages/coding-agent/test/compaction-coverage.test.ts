import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgJudgmentPrivacyMode } from "../src/judgment/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { appendCoverageNote, insertCoverageNote } from "@oh-my-pi/pi-coding-agent/session/compaction-coverage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { assistantMsg, userMsg } from "./utilities";

const LONG_REQUEST = "Please migrate the scheduler to the new retry policy without touching the public API.";
const OTHER_REQUEST = "Keep every commit message in conventional-commits form; the release tooling depends on it.";

afterEach(() => vi.restoreAllMocks());
function user(content: string): AgentMessage {
	return { role: "user", content, timestamp: 1 };
}
function typeSafeRegistry() {
	// The judge role draws candidates from the registry's available models and
	// resolves their key through the registry, so a credential-only stub never
	// reaches the native backend.
	const model = getBundledModel("typesafe", "jev-latest")!;
	return {
		authStorage: {
			credentials: { list: () => [{ id: 1 }] },
			keys: { source: () => ({ kind: "api_key" }), resolver: () => "ts-key" },
		},
		getAvailable: () => [model],
		getApiKey: async () => "ts-key",
		resolver: () => "ts-key",
		resolveModelHeaders: async () => undefined,
	} as never;
}
function vendor(covered = 0.1) {
	const sent: Array<{
		state: { summary: string; requests: string[]; history: unknown[] };
		questions: Record<string, { type: string }>;
	}> = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (_url, init) => {
			const request = JSON.parse(String(init?.body));
			sent.push(request);
			return Response.json({
				model: "jev-1.13.0",
				answers: Object.fromEntries(
					Object.keys(request.questions).map(key => [
						key,
						{ type: "noul", noul: key.startsWith("covered") ? covered : 0.95 },
					]),
				),
				usage: { input_tokens: 300, output_tokens: 3 },
			});
		}),
	);
	return sent;
}
describe("compaction coverage", () => {
	it("disabled coverage is inert", async () => {
		const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				throw new Error("unexpected test network");
			}),
		);
		expect(
			await appendCoverageNote("Summary.", {
				settings: Settings.isolated({}),
				registry: typeSafeRegistry(),
				messages: [user(LONG_REQUEST)],
			}),
		).toBe("Summary.");
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("shared native calls check coverage, applicability and constraint status and account usage", async () => {
		const sent = vendor();
		const onUsage = vi.fn();
		const summary = "Summary.\n\n<files>\nsrc/a.ts (RW)\n</files>\n";
		const result = await appendCoverageNote(summary, {
			settings: Settings.isolated({
				"compaction.coverageCheck": true,
				modelRoles: { judge: "typesafe/jev-latest" },
			}),
			registry: typeSafeRegistry(),
			messages: [user(LONG_REQUEST), user("Do not deploy.")],
			onUsage,
		});
		expect(Object.keys(sent[0].questions)).toEqual([
			"covered0",
			"active0",
			"constraint0",
			"covered1",
			"active1",
			"constraint1",
		]);
		expect(sent[0].state.requests).toEqual([LONG_REQUEST, "Do not deploy."]);
		expect(sent[0].state.history).toHaveLength(2);
		expect(result).toContain("> Do not deploy.");
		expect(result).toContain("historical user quotes");
		expect(result.endsWith("<files>\nsrc/a.ts (RW)\n</files>\n")).toBe(true);
		expect(onUsage).toHaveBeenCalledTimes(1);
		expect(onUsage.mock.calls[0][0]).toMatchObject({
			provider: "typesafe",
			model: "jev-latest",
			responseModel: "jev-1.13.0",
			stopReason: "stop",
		});
		expect(onUsage.mock.calls[0][0].usage.cost.total).toBeGreaterThan(0);
	});
	it("covered requests leave the summary byte-identical", async () => {
		vendor(0.95);
		expect(
			await appendCoverageNote("Summary.", {
				settings: Settings.isolated({
					"compaction.coverageCheck": true,
					modelRoles: { judge: "typesafe/jev-latest" },
				}),
				registry: typeSafeRegistry(),
				messages: [user(LONG_REQUEST)],
			}),
		).toBe("Summary.");
	});
	it("shared privacy blocks coverage before any network request", async () => {
		const settings = Settings.isolated({
			"compaction.coverageCheck": true,
			modelRoles: { judge: "typesafe/jev-latest" },
		});
		cfgJudgmentPrivacyMode.set(settings, "no-network");
		const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				throw new Error("unexpected test network");
			}),
		);
		expect(
			await appendCoverageNote("Summary.", {
				settings,
				registry: typeSafeRegistry(),
				messages: [user(LONG_REQUEST)],
			}),
		).toBe("Summary.");
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("empty input and unavailable backends keep the generated summary", async () => {
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(asGlobalFetch(async () => new Response(null, { status: 401 })));
		const settings = Settings.isolated({
			"compaction.coverageCheck": true,
			modelRoles: { judge: "typesafe/jev-latest" },
		});
		expect(
			await appendCoverageNote("Summary.", { settings, registry: typeSafeRegistry(), messages: [user(" ")] }),
		).toBe("Summary.");
		expect(fetcher).not.toHaveBeenCalled();
		expect(
			await appendCoverageNote("Summary.", {
				settings,
				registry: typeSafeRegistry(),
				messages: [user(LONG_REQUEST)],
			}),
		).toBe("Summary.");
		expect(fetcher).toHaveBeenCalled();
	});
	it("preserves the file-operation tail and supports native replay slots", () => {
		const note = "## Coverage reminders\n\n> constraint";
		const files = "<files>\na.ts (RW)\n</files>";
		expect(insertCoverageNote(`Summary.\n\n${files}`, note)).toBe(`Summary.\n\n${note}\n\n${files}`);
		expect(insertCoverageNote("Summary.", note)).toBe(`Summary.\n\n${note}\n`);
		expect(insertCoverageNote(files, note)).toBe(`${note}\n\n${files}`);
		expect(insertCoverageNote("", note)).toBe(`${note}\n`);
	});
	describe("Anthropic native compaction", () => {
		let tempDir: TempDir;
		let authStorage: AuthStorage | undefined;
		let session: AgentSession | undefined;

		beforeEach(() => {
			tempDir = TempDir.createSync("@pi-coverage-native-");
		});

		afterEach(async () => {
			await session?.dispose();
			authStorage?.close();
			tempDir.removeSync();
		});

		it("also carries the note in the preserved slot the provider replays after the native block", async () => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled test model to exist");
			const settings = Settings.isolated({
				"compaction.coverageCheck": true,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
				modelRoles: { judge: "typesafe/jev-latest" },
			});
			authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
			authStorage.keys.setRuntime(model.provider, "anthropic-token");
			authStorage.keys.setRuntime("typesafe", "ts-key");
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
			const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
			session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
			session.subscribe(() => {});
			for (const [userText, assistantText] of [
				[LONG_REQUEST, "first answer"],
				[OTHER_REQUEST, "second answer"],
			] as const) {
				const userMessage = userMsg(userText);
				const assistantMessage = assistantMsg(assistantText);
				session.agent.appendMessage(userMessage);
				session.sessionManager.appendMessage(userMessage);
				session.agent.appendMessage(assistantMessage);
				session.sessionManager.appendMessage(assistantMessage);
			}

			// What compact() produces for a native summary: the API text is the
			// entry text and the byte-identical block content; the harness file
			// lists travel beside it because the replayed block drops the text.
			const filesText = "<files>\n# /repo/src/\nscheduler.ts (RW)\n</files>";
			const native = {
				provider: model.provider,
				content: "native summary",
				encryptedContent: "enc_state_1",
				filesText,
				model: model.id,
				usedTokens: 60_000,
			};
			vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: `native summary\n\n${filesText}\n`,
				shortSummary: "native",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: 1,
				preserveData: { anthropicCompaction: native },
			}));
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (_url, init) => {
					const { questions } = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
					return Response.json({
						model: "jev-1.13.0",
						answers: Object.fromEntries(
							Object.keys(questions).map(key => [
								key,
								{ type: "noul", noul: key.startsWith("covered") ? 0.1 : 0.95 },
							]),
						),
						usage: { input_tokens: 100, output_tokens: 1 },
					});
				}),
			);

			await session.compact();

			const entry = session.sessionManager.getEntries().find(candidate => candidate.type === "compaction");
			if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
			const head = "native summary\n\n";
			const tail = `\n\n${filesText}\n`;
			expect(entry.summary.startsWith(head)).toBe(true);
			expect(entry.summary.endsWith(tail)).toBe(true);
			const note = entry.summary.slice(head.length, entry.summary.length - tail.length);
			expect(note.startsWith("## Coverage reminders")).toBe(true);
			expect(note).toContain(`> ${LONG_REQUEST}`);
			// The block content stays byte-identical to its opaque state; the note
			// rides ahead of the file lists in the slot replayed after the block.
			expect(entry.preserveData?.anthropicCompaction).toEqual({ ...native, filesText: `${note}\n\n${filesText}` });
		});
	});
});
