import { appendFileSync } from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { waitForFile } from "../helpers/file-handshake";

// Real RPC dispatch and session queues; only the external model response is scripted.
const authStorage = await AuthStorage.create(path.join(process.cwd(), "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(process.cwd(), "models.yml"));
const started: MockResponse = { content: ["Started"] };
// Streams until the test aborts the turn; the delay only bounds a leaked process.
const held: MockResponse = { content: ["Started"], delayMs: 600_000 };
// QUEUED_RPC_SCRIPT varies only the first model call, which otherwise answers at once:
// - "hold": streams until aborted.
// - "until-steer": streams until a steer is queued (e.g. a follow-up promoted mid-turn), then
//   answers without taking it, so the steer runs as the next turn.
// - "internal-steer": queues a non-user (agent-attributed) steer as the call starts, then holds.
// - "live-steer": the provider claims the first user steer into the streaming response,
//   as a live-steering provider (Codex `response.steer`) does, then holds.
// - "live-steer-hold": accepts live steering, then stays in flight until aborted.
// - "peer-queue": waits for an explicit release and snapshots the real Agent queues.
// - "agent-run": the agent starts a run on its own (no client prompt) at startup; its call
//   answers once a submission is admitted while it streams.
// QUEUED_RPC_SESSION_FILE opens an isolated file-backed JSONL journal, never history.db.
// QUEUED_RPC_REQUEST_LOG records actual model requests across fixture restarts.
const firstCall: Record<string, MockHandler> = {
	hold: held,
	instant: { content: ["Handled queued request"] },
	"peer-queue": async () => {
		await waitForFile(path.join(process.cwd(), "peer-queue-release"));
		await Bun.write(
			path.join(process.cwd(), "peer-queues.json"),
			JSON.stringify({ steering: agent.peekSteeringQueue(), followUp: agent.peekFollowUpQueue() }),
		);
		return started;
	},
	"until-steer": async (_context, options) => {
		const live = options?.liveSteering;
		const signal = options?.signal;
		if (!live || !signal) throw new Error("queued-message-rpc-agent: the mock call has no live steering channel");
		await live.wait(signal);
		return started;
	},
	"internal-steer": () => {
		void session.sendCustomMessage(
			{ customType: "test-internal-steer", content: "internal steer", display: true, attribution: "agent" },
			{ deliverAs: "steer" },
		);
		return held;
	},
	"live-steer": async (_context, options) => {
		const live = options?.liveSteering;
		const signal = options?.signal;
		if (live && signal) {
			await live.wait(signal);
			(await live.claim(signal))?.accept();
		}
		return held;
	},
	"live-steer-hold": async (_context, options) => {
		const live = options?.liveSteering;
		const signal = options?.signal;
		if (!live || !signal) throw new Error("Native live steering was not offered");
		await Bun.write(path.join(process.cwd(), "live-steer-ready"), "");
		await live.wait(signal);
		const claim = await live.claim(signal);
		if (!claim) throw new Error("Provider could not claim the native live steer");
		claim.accept();
		await Bun.write(path.join(process.cwd(), "live-steer-accepted"), "");
		return { content: ["Started"], delayMs: 60_000 };
	},
	"agent-run": async (_context, options) => {
		while (!session.hasAdmittedSubmission) await delay(10, undefined, { signal: options?.signal });
		return started;
	},
};
const mock = createMockModel({
	responses: [firstCall[Bun.env.QUEUED_RPC_SCRIPT ?? ""] ?? started],
	handler: { content: ["Handled queued request"] },
});
const sessionManager = Bun.env.QUEUED_RPC_SESSION_FILE
	? await SessionManager.open(Bun.env.QUEUED_RPC_SESSION_FILE, process.cwd(), undefined, {
			initialCwd: process.cwd(),
			suppressBreadcrumb: true,
		})
	: SessionManager.inMemory(process.cwd());

async function runLocalEffect(kind: "extension" | "custom"): Promise<void> {
	appendFileSync(path.join(process.cwd(), "local-effects.jsonl"), `${JSON.stringify({ kind, phase: "started" })}\n`);
	await Bun.write(path.join(process.cwd(), `${kind}-started`), "");
	await waitForFile(path.join(process.cwd(), `${kind}-release`));
	appendFileSync(path.join(process.cwd(), "local-effects.jsonl"), `${JSON.stringify({ kind, phase: "completed" })}\n`);
}

let extensionRunner: ExtensionRunner | undefined;
if (Bun.env.QUEUED_RPC_RECOVERY_EFFECTS === "1") {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(
		pi => {
			pi.registerCommand("recovery-extension", {
				description: "Perform a held local effect",
				handler: async () => {
					await runLocalEffect("extension");
				},
			});
		},
		process.cwd(),
		new EventBus(),
		runtime,
		"recovery-effects",
	);
	extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
}

// The reviewer skill backs the queued `/skill:` rows.
const skillPath = path.join(process.cwd(), "reviewer", "SKILL.md");
await Bun.write(
	skillPath,
	"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code carefully.\n",
);
if (Bun.env.QUEUED_RPC_HOLD_SKILL_READ === "1") {
	// Hold the actual skill-file read, not prompt admission or the input gate.
	const realFile = Bun.file.bind(Bun);
	Bun.file = (source, options) => {
		const file = realFile(source as string, options);
		if (source === skillPath) {
			const text = file.text.bind(file);
			file.text = async () => {
				await Bun.write(path.join(process.cwd(), "skill-read-started"), "");
				await waitForFile(path.join(process.cwd(), "skill-read-release"));
				return text();
			};
		}
		return file;
	};
}
const agent = new Agent({
	getApiKey: () => "test-key",
	convertToLlm,
	initialState: {
		model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
		systemPrompt: ["Test"],
		tools: [],
		messages: sessionManager.buildSessionContext().messages,
	},
	streamFn: (model, context, options) => {
		if (Bun.env.QUEUED_RPC_REQUEST_LOG) {
			appendFileSync(Bun.env.QUEUED_RPC_REQUEST_LOG, `${JSON.stringify(context.messages)}\n`);
		}
		return mock.stream(model, context, options);
	},
});
// A model turn with a pending owned job yields without ending the run.
const jobs = Bun.env.QUEUED_RPC_SCRIPT === "paused-job" ? new AsyncJobManager({}) : undefined;
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
	extensionRunner,
	customCommands:
		Bun.env.QUEUED_RPC_RECOVERY_EFFECTS === "1"
			? [
					{
						path: import.meta.path,
						resolvedPath: import.meta.path,
						source: "project",
						command: {
							name: "recovery-custom",
							description: "Perform a held custom-command effect",
							execute: async () => {
								await runLocalEffect("custom");
								return undefined;
							},
						},
					},
				]
			: [],
	skills: [
		{
			name: "reviewer",
			description: "Review code",
			filePath: skillPath,
			baseDir: path.dirname(skillPath),
			source: "project",
		},
	],
	skillsSettings: { enableSkillCommands: true },
	...(jobs ? { agentId: "Main", ownedAsyncJobManager: jobs } : {}),
});
jobs?.register("bash", "wake the run", ({ signal }) => delay(600_000, "job finished", { signal }), { ownerId: "Main" });
// Test-only host submission: prepared queue groups and raw input share the real journal.
for (const input of JSON.parse(Bun.env.QUEUED_RPC_RAW_INPUTS ?? "[]") as Array<
	string | { rawText: string; text?: string; images?: ImageContent[]; prepared?: boolean }
>) {
	const rawText = typeof input === "string" ? input : input.rawText;
	if (typeof input !== "string" && input.prepared) {
		await session.followUp(input.text ?? rawText, input.images);
		continue;
	}
	const source = Bun.env.QUEUED_RPC_RAW_SOURCE === "queue" ? "queue" : "compaction";
	const id = await session.stagePendingInput(
		rawText,
		"followUp",
		typeof input === "string" ? undefined : input.images,
		{ source },
	);
	if (typeof input !== "string" && input.text !== undefined)
		await session.updatePendingInputDispatch(id, input.text, input.images);
	session.releasePendingInput(id);
}
if (Bun.env.QUEUED_RPC_SCRIPT === "agent-run") void agent.prompt("agent-started turn");
await runRpcMode(session);
