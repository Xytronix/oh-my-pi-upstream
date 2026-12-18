import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolCall, AgentToolResult, SpeculativeLaunchAuthorizer } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { rasterizeSvg } from "@oh-my-pi/pi-natives";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { type AsyncJob, AsyncJobManager, type AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { isTaskToolDetails, type TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { __resetDirsFromEnvForTests, isRecord, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createTaskModelFixture } from "../helpers/model-fixtures";

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const WORKER: AgentDefinition = {
	name: "ImageWorker",
	description: "Inspect selected images",
	systemPrompt: "Inspect the assigned image and yield the result.",
	source: "user",
	tools: ["read", "yield"],
	// The fixture answers through `yield`, which only a schema-bound worker has.
	output: {},
};
const ASSIGNMENT = "Identify the selected subject; preserve this assignment 世界.";
const OBSERVATION = { observation: "image inspected" };
const BACKUP_OBSERVATION = { observation: "backup inspected image" };
let root: string;
let savedEnv: Record<string, string | undefined>;
const cleanups: Array<() => void | Promise<void>> = [];

interface ProviderRequest {
	model: string;
	messages: Array<{
		role: string;
		content?: string | Array<{ type: string; text?: string; image_url?: { url: string } }> | null;
	}>;
}

function isProviderRequest(value: unknown): value is ProviderRequest {
	if (!isRecord(value) || typeof value.model !== "string" || !Array.isArray(value.messages)) return false;
	return value.messages.every(message => {
		if (!isRecord(message) || typeof message.role !== "string") return false;
		const content = message.content;
		return (
			content === undefined ||
			content === null ||
			typeof content === "string" ||
			(Array.isArray(content) &&
				content.every(
					block =>
						isRecord(block) &&
						typeof block.type === "string" &&
						(block.text === undefined || typeof block.text === "string") &&
						(block.image_url === undefined ||
							(isRecord(block.image_url) && typeof block.image_url.url === "string")),
				))
		);
	});
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-task-image-handoff-"));
	const home = path.join(root, "home");
	await fs.mkdir(home, { recursive: true });
	process.env.HOME = Bun.env.HOME = home;
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	AsyncJobManager.setInstance(undefined);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) {
			delete process.env[key];
			delete Bun.env[key];
		} else {
			process.env[key] = Bun.env[key] = savedEnv[key];
		}
	}
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

// Observe native OpenAI request bytes, not a task/session accessor or a tool-list heuristic.
function imagesIn(request: ProviderRequest): ImageContent[] {
	return request.messages.flatMap(message =>
		Array.isArray(message.content)
			? message.content.flatMap(block => {
					if (block.type !== "image_url") return [];
					const match = /^data:([^;]+);base64,(.*)$/.exec(block.image_url?.url ?? "");
					const mimeType = match?.[1];
					const data = match?.[2];
					if (!mimeType || !data) throw new Error("Fixture received an image without inline bytes and MIME");
					const image: ImageContent = { type: "image", mimeType, data };
					return [image];
				})
			: [],
	);
}

function textIn(request: ProviderRequest): string {
	return request.messages
		.map(message =>
			typeof message.content === "string"
				? message.content
				: (message.content
						?.filter(block => block.type === "text")
						.map(block => block.text)
						.join("\n") ?? ""),
		)
		.join("\n");
}

function expectAccepted(result: AgentToolResult, observations = [OBSERVATION]): void {
	if (!isTaskToolDetails(result.details)) throw new Error(`Missing final task details: ${JSON.stringify(result)}`);
	expect(
		result.details?.results.map(item => ({
			exitCode: item.exitCode,
			error: item.error,
			data: item.exitCode === 0 ? JSON.parse(item.output) : item.output,
		})),
	).toEqual(observations.map(data => ({ exitCode: 0, error: undefined, data })));
}

async function fixture(
	options: {
		batch?: boolean;
		async?: boolean;
		blockImages?: boolean;
		denyRead?: boolean;
		textParent?: boolean;
		retry?: boolean;
	} = {},
) {
	const cwd = path.join(root, "home", "work");
	await fs.mkdir(cwd, { recursive: true });
	// Native normalization preserves these bounded PNGs verbatim (both edges >=200px).
	const selectedBytes = await rasterizeSvg(
		new TextEncoder().encode(
			'<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="red"/></svg>',
		),
		256,
		256,
	);
	const unrelatedBytes = await rasterizeSvg(
		new TextEncoder().encode(
			'<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="blue"/></svg>',
		),
		256,
		256,
	);
	const selected: ImageContent = { type: "image", mimeType: "image/png", data: selectedBytes.toBase64() };
	const unrelated: ImageContent = { type: "image", mimeType: "image/png", data: unrelatedBytes.toBase64() };
	const selectedPath = path.join(cwd, "selected.png");
	await Bun.write(selectedPath, selectedBytes);
	const childStarted = Promise.withResolvers<void>();
	const scenario: {
		parentRead?: string;
		childGate?: { assignment: string; promise: Promise<void> };
		reminder?: boolean;
		failPrimary?: boolean;
		beforeCreate?: (config: sdk.CreateAgentSessionOptions | undefined) => void;
	} = {};
	const requests: ProviderRequest[] = [];
	let childTurns = 0;
	// Same native registry + local OpenAI SSE completion pattern as executor-first-turn-recovery.
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname === "/selected.png") {
				return new Response(selectedBytes, { headers: { "content-type": "image/png" } });
			}
			const body: unknown = await request.json();
			if (!isProviderRequest(body)) throw new Error("Invalid native provider request fixture shape");
			requests.push(body);
			let tool: { name: string; arguments: Record<string, unknown> } | undefined;
			let text = "label";
			if (body.model === "parent" || body.model === "text-only") {
				if (scenario.parentRead && !body.messages.some(message => message.role === "tool")) {
					tool = { name: "read", arguments: { path: scenario.parentRead } };
				} else {
					text = "parent ready";
				}
			} else if (body.model === "primary" || body.model === "fallback") {
				childTurns++;
				childStarted.resolve();
				if (scenario.childGate && textIn(body).includes(scenario.childGate.assignment)) {
					await scenario.childGate.promise;
				}
				if (body.model === "primary" && scenario.failPrimary) {
					return Response.json(
						{ error: { message: "fixture unauthorized", type: "authentication_error" } },
						{ status: 401 },
					);
				}
				if (scenario.reminder && childTurns === 1) {
					text = "draft: awaiting yield reminder";
				} else {
					tool = {
						name: "yield",
						arguments: { type: "result", data: body.model === "fallback" ? BACKUP_OBSERVATION : OBSERVATION },
					};
				}
			}
			const id = `image-handoff-${requests.length}`;
			const chunk = (delta: unknown, finishReason?: string) =>
				`data: ${JSON.stringify({
					id,
					model: body.model,
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
				})}\n\n`;
			const delta = tool
				? {
						tool_calls: [
							{
								index: 0,
								id: `call-${id}`,
								type: "function",
								function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
							},
						],
					}
				: { content: text };
			return new Response(chunk(delta) + chunk({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n", {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	const settings = Settings.isolated({
		"task.batch": options.batch ?? false,
		"task.structured": true,
		"task.isolation.enabled": false,
		"modelPolicy.select": "on",
		"modelPolicy.fallback": options.retry ? "within-policy" : "off",
		"task.enableLsp": false,
		"task.agentIdleTtlMs": 0,
		"task.maxConcurrency": 1,
		"task.completionProbe": false,
		"task.speculativeLaunch": true,
		"task.routingConservativeProfile": "",
		"decision.subagentRouting.mode": "off",
		"retry.enabled": options.retry ?? false,
		"retry.baseDelayMs": 1,
		"retry.maxRetries": 1,
		"retry.modelFallback": options.retry ?? false,
		"images.autoResize": false,
		"images.blockImages": options.blockImages ?? false,
		"images.describeForTextModels": false,
		"compaction.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		"prewalk.enabled": false,
		"features.unexpectedStopDetection": "none",
		"tools.approval": options.denyRead ? { read: "deny" } : {},
	});
	const models = createTaskModelFixture(settings, { baseUrl: `${server.url.origin}/v1` });
	const registry = models.modelRegistry;
	registry.registerProvider("handoff-text", {
		api: "openai-completions",
		baseUrl: `${server.url.origin}/v1`,
		apiKey: "fixture-key",
		models: [
			{
				id: "text-only",
				name: "Text only",
				reasoning: false,
				supportsTools: true,
				input: ["text"],
				contextWindow: 128000,
				maxTokens: 8192,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	const textModel = registry.find("handoff-text", "text-only");
	if (!textModel) throw new Error("Native text-only fixture model missing");
	cfgModelRoles.override(settings, {
		default: models.selectors.parent,
		vision: models.selectors.primary,
		text: "handoff-text/text-only",
		tiny: models.selectors.unassigned,
	});
	cfgRetryFallbackChains.override(settings, options.retry ? { vision: [models.selectors.fallback] } : {});
	const sessions: AgentSession[] = [];
	const createSession = sdk.createAgentSession;
	vi.spyOn(sdk, "createAgentSession").mockImplementation(async config => {
		scenario.beforeCreate?.(config);
		const created = await createSession({
			...config,
			agentDir: path.join(root, "home", ".omp", "agent"),
			disableExtensionDiscovery: true,
			skipPythonPreflight: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
		});
		sessions.push(created.session);
		return created;
	});
	cleanups.push(async () => {
		for (const session of sessions) await session.dispose();
		registry.unregisterProvider("handoff-text");
		models.close();
		server.stop(true);
	});
	const { session: parent } = await sdk.createAgentSession({
		cwd,
		authStorage: models.authStorage,
		modelRegistry: registry,
		settings,
		model: options.textParent ? textModel : models.models.parent,
		sessionManager: SessionManager.inMemory(cwd),
		toolNames: ["read", "task"],
		// Without `async`, the worker blocks: the call returns the child's result instead of a job.
		inheritedSessionAgents: [options.async ? WORKER : { ...WORKER, blocking: true }],
		spawns: "*",
		agentId: "Main",
		enableLsp: false,
		enableMCP: false,
		enableIrc: false,
	});
	// SDK roots own a fresh manager; the asyncJobManager option is inherited only by children.
	const manager = parent.asyncJobManager;
	if (!manager) throw new Error("SDK parent did not expose its root-owned async job manager");
	const tool = parent.getToolByName("task");
	if (!tool) throw new Error("Task tool unavailable in real parent session");
	return {
		parent,
		tool,
		settings,
		manager,
		scenario,
		models,
		textModel,
		requests,
		selected,
		unrelated,
		selectedPath,
		locator: `${server.url.origin}/selected.png`,
		childStarted,
	};
}

async function executeTask(tool: AgentTool, manager: AsyncJobManagerApi, id: string, params: TaskParams) {
	const result = await tool.execute(id, params);
	await manager.waitForOwnerJobs("Main");
	return result;
}

it("hands off only the explicitly selected current user image without mutating parent history", async () => {
	const f = await fixture();
	await f.parent.prompt("Two different images", { images: [f.unrelated, f.selected] });
	const userHistory = JSON.stringify(f.parent.messages.filter(message => message.role === "user"));
	const result = await executeTask(f.tool, f.manager, "selected-user-image", {
		name: "SelectedUser",
		agent: WORKER.name,
		task: ASSIGNMENT,
		solutionSpace: "one image to inspect",
		model: "@vision",
		images: ["attachment://2"],
	});
	expectAccepted(result);
	expect(
		f.requests
			.filter(request => request.model === "primary")
			.map(request => ({
				images: imagesIn(request),
				assignment: textIn(request).includes(ASSIGNMENT),
				inheritedParentText: textIn(request).includes("Two different images"),
			})),
	).toEqual([{ images: [f.selected], assignment: true, inheritedParentText: false }]);
	expect(JSON.stringify(f.parent.messages.filter(message => message.role === "user"))).toBe(userHistory);
}, 15_000);

it("hands a tool-origin URL image to the child even when the parent has no user attachment", async () => {
	const f = await fixture();
	f.scenario.parentRead = f.locator;
	await f.parent.prompt("Read the image at this exact URL.");
	expect(f.parent.getImageAttachments()).toEqual([]);
	expect(
		f.parent.messages.flatMap(message =>
			message.role === "toolResult" && Array.isArray(message.content)
				? message.content.filter((block): block is ImageContent => block.type === "image")
				: [],
		),
	).toEqual([f.selected]);
	const result = await executeTask(f.tool, f.manager, "selected-tool-image", {
		name: "SelectedTool",
		agent: WORKER.name,
		task: ASSIGNMENT,
		solutionSpace: "one image",
		model: "@vision",
		images: [f.locator],
	});
	expectAccepted(result);
	expect(
		f.requests
			.filter(request => request.model === "primary")
			.map(request => ({ images: imagesIn(request), assignment: textIn(request).includes(ASSIGNMENT) })),
	).toEqual([{ images: [f.selected], assignment: true }]);
}, 15_000);

it("can load an explicitly selected local image for a text-only parent", async () => {
	const f = await fixture({ textParent: true });
	const result = await executeTask(f.tool, f.manager, "text-parent-image", {
		name: "TextParentImage",
		agent: WORKER.name,
		task: ASSIGNMENT,
		solutionSpace: "one image",
		model: "@vision",
		images: [f.selectedPath],
	});
	expectAccepted(result);
	expect(f.requests.filter(request => request.model === "primary").map(imagesIn)).toEqual([[f.selected]]);
}, 15_000);

it("omitted images do not forward any older parent images", async () => {
	const f = await fixture();
	await f.parent.prompt("Unrelated earlier photograph", { images: [f.unrelated] });
	const result = await executeTask(f.tool, f.manager, "unrelated-task", {
		name: "NoImage",
		agent: WORKER.name,
		task: "Work only on this text assignment",
		solutionSpace: "given task",
		model: "@vision",
	});
	expectAccepted(result);
	expect(f.requests.filter(request => request.model === "primary").map(imagesIn)).toEqual([[]]);
}, 15_000);

it.each([
	"missing",
	"text-file",
	"attachment",
	"image-question",
	"exec-route",
	"disabled-read",
	"denied-read",
	"blocked-images",
	"text-model",
])(
	"rejects %s before making any model request",
	async reason => {
		const f = await fixture({ blockImages: reason === "blocked-images", denyRead: reason === "denied-read" });
		let locator = f.selectedPath;
		if (reason === "missing") locator = path.join(root, "absent.png");
		if (reason === "text-file") {
			locator = path.join(root, "not-an-image.txt");
			await Bun.write(locator, "not image content");
		}
		if (reason === "attachment") locator = "attachment://999";
		if (reason === "image-question") locator += "?q=identify";
		if (reason === "exec-route") locator = "xd://eval";
		if (reason === "disabled-read") await f.parent.setActiveToolsByName(["task"]);
		const result = await f.tool.execute(`invalid-${reason}`, {
			name: "RejectedImage",
			agent: WORKER.name,
			task: ASSIGNMENT,
			solutionSpace: "one image",
			model: reason === "text-model" ? "@text" : "@vision",
			images: [locator],
		});
		expect(result).toMatchObject({ isError: true, details: { results: [] } });
		expect(
			result.content
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join("\n"),
		).toMatch(/image|read|worker/i);
		expect(f.requests).toEqual([]);
	},
	15_000,
);

it("an invalid batch image prevents every child model request", async () => {
	const f = await fixture({ batch: true });
	const result = await f.tool.execute("invalid-image-batch", {
		context: "Do not launch any item until its explicit inputs are valid.",
		tasks: [
			{
				name: "ValidImage",
				agent: WORKER.name,
				task: ASSIGNMENT,
				solutionSpace: "one image",
				model: "@vision",
				images: [f.selectedPath],
			},
			{
				name: "InvalidImage",
				agent: WORKER.name,
				task: ASSIGNMENT,
				solutionSpace: "one image",
				model: "@vision",
				images: [path.join(root, "missing.png")],
			},
		],
	});
	expect(result).toMatchObject({ isError: true, details: { results: [] } });
	expect(f.requests).toEqual([]);
}, 15_000);

it("batch images remain item-scoped, not shared with unrelated children", async () => {
	const f = await fixture({ batch: true });
	const result = await executeTask(f.tool, f.manager, "image-batch", {
		context: "Inspect independently; shared context stays text.",
		tasks: [
			{
				name: "ImageItem",
				agent: WORKER.name,
				task: ASSIGNMENT,
				solutionSpace: "one image",
				model: "@vision",
				images: [f.selectedPath],
			},
			{
				name: "TextItem",
				agent: WORKER.name,
				task: "Unrelated text-only item",
				solutionSpace: "given text",
				model: "@vision",
			},
		],
	});
	expectAccepted(result, [OBSERVATION, OBSERVATION]);
	expect(
		f.requests
			.filter(request => request.model === "primary")
			.map(request => ({ images: imagesIn(request), assignment: textIn(request).includes(ASSIGNMENT) })),
	).toEqual([
		{ images: [f.selected], assignment: true },
		{ images: [], assignment: false },
	]);
}, 15_000);

it("yield reminders and followup turns do not append the initial image again", async () => {
	const f = await fixture();
	f.scenario.reminder = true;
	const initial = await executeTask(f.tool, f.manager, "reminder-image", {
		name: "ReminderImage",
		agent: WORKER.name,
		task: ASSIGNMENT,
		solutionSpace: "one image",
		model: "@vision",
		images: [f.selectedPath],
	});
	expectAccepted(initial);
	const followup = await runSubagentFollowUpTurn({
		id: "ReminderImage",
		agent: WORKER,
		message: "Continue without a new image",
		outputSchema: WORKER.output,
	});
	expect({ exitCode: followup.exitCode, data: JSON.parse(followup.output), error: followup.error }).toEqual({
		exitCode: 0,
		data: OBSERVATION,
		error: undefined,
	});
	expect(f.requests.filter(request => request.model === "primary").map(imagesIn)).toEqual([
		[f.selected],
		[f.selected],
		[f.selected],
	]);
	const live = AgentRegistry.global().get("ReminderImage")?.session;
	expect(
		live?.messages.flatMap(message =>
			"content" in message && Array.isArray(message.content)
				? message.content.filter((block): block is ImageContent => block.type === "image")
				: [],
		),
	).toEqual([f.selected]);
}, 15_000);

it("provider retry recovery reuses the selected image bytes without refetching or duplicating them", async () => {
	const read = vi.spyOn(ReadTool.prototype, "execute");
	const f = await fixture({ retry: true });
	f.scenario.failPrimary = true;
	const result = await executeTask(f.tool, f.manager, "retry-image", {
		name: "RetryImage",
		agent: WORKER.name,
		task: ASSIGNMENT,
		solutionSpace: "one image",
		model: "@vision",
		images: [f.selectedPath],
	});
	expectAccepted(result, [BACKUP_OBSERVATION]);
	expect(
		f.requests
			.filter(request => request.model === "primary" || request.model === "fallback")
			.map(request => ({ model: request.model, images: imagesIn(request) })),
	).toEqual([
		{ model: "primary", images: [f.selected] },
		{ model: "fallback", images: [f.selected] },
	]);
	expect(read.mock.calls.filter(([, params]) => params.path === f.selectedPath)).toHaveLength(1);
}, 15_000);

it("queued async work retains the explicitly selected snapshot despite later parent input and file changes", async () => {
	const f = await fixture({ async: true });
	const hold = Promise.withResolvers<void>();
	const holdingAssignment = "Hold the child execution slot";
	f.scenario.childGate = { assignment: holdingAssignment, promise: hold.promise };
	await f.tool.execute("hold-slot", {
		name: "HoldingImage",
		agent: WORKER.name,
		task: holdingAssignment,
		solutionSpace: "given task",
		model: "@vision",
	});
	await f.childStarted.promise;
	let queuedJob: AsyncJob | undefined;
	try {
		const queued = await f.tool.execute("queued-image", {
			name: "QueuedImage",
			agent: WORKER.name,
			task: ASSIGNMENT,
			solutionSpace: "one image",
			model: "@vision",
			images: [f.selectedPath],
		});
		if (!isTaskToolDetails(queued.details) || !queued.details.async) {
			throw new Error(`Task did not return its async job address: ${JSON.stringify(queued)}`);
		}
		queuedJob = f.manager.getJob(queued.details.async.jobId);
		if (!queuedJob) throw new Error(`Returned task job ${queued.details.async.jobId} is unavailable`);
		expect(queuedJob).toMatchObject({ status: "running", queued: true });
		expect(f.requests.filter(request => request.model === "primary").map(imagesIn)).toEqual([[]]);
		await Bun.write(f.selectedPath, Buffer.from(f.unrelated.data, "base64"));
		await f.parent.prompt("A later unrelated attachment", { images: [f.unrelated] });
	} finally {
		hold.resolve();
	}
	if (!queuedJob) throw new Error("Queued task did not register a job");
	await queuedJob.promise;
	await f.manager.waitForOwnerJobs("Main");
	expect(queuedJob).toMatchObject({ status: "completed", resultText: expect.stringContaining("image inspected") });
	expect(
		f.requests
			.filter(request => request.model === "primary")
			.map(request => ({ images: imagesIn(request), assignment: textIn(request).includes(ASSIGNMENT) })),
	).toEqual([
		{ images: [], assignment: false },
		{ images: [f.selected], assignment: true },
	]);
}, 15_000);

it("streaming adoption preserves the image snapshot and performs one authorized locator read", async () => {
	const read = vi.spyOn(ReadTool.prototype, "execute");
	const f = await fixture({ batch: true });
	const gate = Promise.withResolvers<void>();
	f.scenario.childGate = { assignment: ASSIGNMENT, promise: gate.promise };
	const sink: SpeculativeLaunchAuthorizer = {
		authorizeLaunch: async () => ({ allowed: true }),
	};
	const call: AgentToolCall = { type: "toolCall", id: "stream-image", name: "task", arguments: {} };
	const args = {
		context: "Inspect this explicit input.",
		tasks: [
			{
				name: "StreamImage",
				agent: WORKER.name,
				task: ASSIGNMENT,
				solutionSpace: "one image",
				model: "@vision",
				images: [f.selectedPath],
			},
		],
	};
	const stream = await f.tool.speculation?.stream?.open({ coordinator: sink, parentToolCallId: call.id });
	if (!stream) throw new Error("Speculative task launch unavailable");
	stream.update(call, JSON.stringify(args));
	try {
		await f.childStarted.promise;
		await Bun.write(f.selectedPath, Buffer.from(f.unrelated.data, "base64"));
		stream.finalize({ toolCall: call, args });
		const resultPromise = executeTask(f.tool, f.manager, call.id, args);
		gate.resolve();
		expectAccepted(await resultPromise);
		expect(f.requests.filter(request => request.model === "primary").map(imagesIn)).toEqual([[f.selected]]);
		expect(read.mock.calls.filter(([, params]) => params.path === f.selectedPath)).toHaveLength(1);
	} finally {
		gate.resolve();
		stream.discard("test ended");
	}
}, 15_000);

it.each([false, true])(
	"deferred model discovery preserves images and rejects text-only resolution (textOnly=%s)",
	async textOnly => {
		const f = await fixture();
		const target = textOnly ? f.textModel : f.models.models.primary;
		const available = vi.spyOn(f.models.modelRegistry, "getAvailable").mockReturnValue([]);
		let deferred = false;
		f.scenario.beforeCreate = config => {
			if (config?.parentTaskPrefix !== "DeferredImage") return;
			deferred = config.model === undefined && config.modelPattern !== undefined;
			available.mockRestore();
		};
		const result = await runSubprocess({
			outputSchema: WORKER.output,
			cwd: f.parent.sessionManager.getCwd(),
			agent: WORKER,
			task: ASSIGNMENT,
			assignment: ASSIGNMENT,
			index: 0,
			id: "DeferredImage",
			images: [f.selected],
			modelOverride: `${target.provider}/${target.id}`,
			modelRegistry: f.models.modelRegistry,
			authStorage: f.models.authStorage,
			settings: f.settings,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			keepAlive: false,
		});
		expect(deferred).toBe(true);
		if (textOnly) {
			expect(result).toMatchObject({ exitCode: 1, error: expect.stringContaining("does not support image input") });
			expect(f.requests).toEqual([]);
		} else {
			expect({ exitCode: result.exitCode, data: JSON.parse(result.output), error: result.error }).toEqual({
				exitCode: 0,
				data: OBSERVATION,
				error: undefined,
			});
			expect(
				f.requests
					.filter(request => request.model === "primary")
					.map(request => ({ images: imagesIn(request), assignment: textIn(request).includes(ASSIGNMENT) })),
			).toEqual([{ images: [f.selected], assignment: true }]);
		}
	},
	15_000,
);
