import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const MODEL: Model = getBundledModel("openai", "gpt-5");

function textReply(text: string): Response {
	const item = { type: "message", id: "message", role: "assistant" };
	const usage = { input_tokens: 8, output_tokens: 2, total_tokens: 10 };
	const events = [
		{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, content: [{ type: "output_text", text }] },
		},
		{ type: "response.completed", response: { id: "turn", status: "completed", usage } },
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

describe("side request session routing", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each(["an entry fork", "a session after /fresh"])(
		"routes handoff and /btw like the live turns of %s",
		async kind => {
			using tempDir = TempDir.createSync("pi-side-request-routing-");
			const cwd = tempDir.path();
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("openai", "test-key");
			const routes: Array<string | null> = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (url, init) => {
					if (!new URL(String(url)).pathname.endsWith("/responses")) return new Response("{}", { status: 404 });
					routes.push(new Headers(init?.headers).get("X-Session-Id"));
					return textReply("## Goal\nContinue the work.");
				}),
			);
			const { session }: { session: AgentSession } = await createAgentSession({
				...LEAN_STARTUP,
				cwd,
				agentDir: cwd,
				sessionManager: SessionManager.create(cwd, cwd),
				agentRegistry: new AgentRegistry(),
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
				settings: Settings.isolated({ "compaction.keepRecentTokens": 1 }),
				model: MODEL,
				workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			});
			try {
				const source = session.sessionManager.getSessionId();
				await session.prompt("first update");
				if (kind === "an entry fork") {
					expect(await session.fork(session.sessionManager.getLeafId()!)).toBe(true);
				} else {
					expect(session.freshSession()).toBeDefined();
				}
				expect(session.sessionId).not.toBe(source);

				const routesOf = async (send: () => Promise<unknown>) => {
					routes.length = 0;
					await send();
					return [...new Set(routes)];
				};
				const live = await routesOf(() => session.prompt("second update"));
				expect(live).toEqual([source]);
				const btw = await routesOf(() => session.runEphemeralTurn({ promptText: "a side question" }));
				const handoff = await routesOf(() => session.compact(undefined, { mode: "handoff" }));
				expect({ btw, handoff }).toEqual({ btw: live, handoff: live });
			} finally {
				await session.dispose();
				authStorage.close();
			}
		},
	);
});
