import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { TempDir } from "@oh-my-pi/pi-utils";

const CLI_PATH = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const BROKER_TOKEN = "configured-upstream-broker-token";
const UPSTREAM_KEY = "configured-upstream-private-key";
const BROKER_TYPESAFE_KEY = "broker-typesafe-key";
const RANK_TOKEN = "configured-upstream-rank-token-at-least-32-characters";

interface GatewayProcess {
	url: string;
	close(): Promise<void>;
}

async function launchGateway(
	agentDir: string,
	brokerUrl: string,
	flags: readonly string[],
	extraEnv: Record<string, string> = {},
) {
	const child = Bun.spawn(
		[process.execPath, CLI_PATH, "auth-gateway", "serve", "--bind=127.0.0.1:0", "--no-auth", ...flags],
		{
			cwd: agentDir,
			env: {
				...process.env,
				HOME: agentDir,
				PI_CODING_AGENT_DIR: agentDir,
				OMP_AGENT_DIR: agentDir,
				OMP_PROFILE: undefined,
				PI_PROFILE: undefined,
				PI_CONFIG_FILES: undefined,
				PI_TEST_RUNTIME: undefined,
				OMP_BIFROST_BASE_URL: undefined,
				OMP_BIFROST_API_KEY: undefined,
				OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: undefined,
				OMP_AUTH_BROKER_URL: brokerUrl,
				OMP_AUTH_BROKER_TOKEN: BROKER_TOKEN,
				TYPESAFE_BASE_URL: undefined,
				...extraEnv,
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const ready = Promise.withResolvers<string>();
	let output = "";
	async function consume(stream: ReadableStream<Uint8Array>) {
		const decoder = new TextDecoder();
		for await (const chunk of stream) {
			output += decoder.decode(chunk, { stream: true });
			const match = /auth-gateway listening on (http:\/\/[^\s]+)/.exec(output);
			if (match?.[1]) ready.resolve(match[1]);
		}
	}
	const drains = Promise.all([consume(child.stdout), consume(child.stderr)]);
	void drains.catch(error => ready.reject(error));
	void child.exited.then(code => ready.reject(new Error(`Gateway exited (${code}): ${output}`)));
	const timer = setTimeout(() => ready.reject(new Error(`Gateway startup timed out: ${output}`)), 30_000);
	async function close() {
		child.kill("SIGTERM");
		const killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
		try {
			await child.exited;
			await drains;
		} finally {
			clearTimeout(killTimer);
		}
	}
	try {
		return { url: await ready.promise, close };
	} catch (error) {
		await close();
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

interface UpstreamCall {
	path: string;
	authorization: string | null;
	providerHeader: string | null;
	modelHeader: string | null;
	body?: unknown;
}

interface GatewayOptions {
	/** Put `bifrost` in the gateway's `disabledProviders`. */
	disabled?: boolean;
	/** A broker `typesafe` login whose base URL (`TYPESAFE_BASE_URL`) is the Bifrost upstream. */
	typesafeViaBifrost?: boolean;
}

async function withGateway(
	flags: readonly string[],
	options: GatewayOptions,
	run: (url: string, calls: UpstreamCall[]) => Promise<void>,
) {
	using dir = TempDir.createSync("@omp-gateway-http-config-");
	const calls: UpstreamCall[] = [];
	const upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const pathname = new URL(request.url).pathname;
			const call: UpstreamCall = {
				path: pathname,
				authorization: request.headers.get("authorization"),
				providerHeader: request.headers.get("x-provider-secret"),
				modelHeader: request.headers.get("x-model-secret"),
			};
			calls.push(call);
			if (call.authorization !== `Bearer ${UPSTREAM_KEY}`) return new Response("unauthorized", { status: 401 });
			if (pathname === "/v1/models") {
				return Response.json({
					data: [
						{ id: "factory/discovered-chat" },
						{ id: "team-gateway/native/discovered" },
						{ id: "bifrost/team-gateway/native/discovered" },
					],
				});
			}
			if (pathname === "/typesafe/v1/systemone") {
				const body = (await request.json()) as { questions: Record<string, unknown> };
				call.body = body;
				return Response.json({
					model: "jev-concrete-producer",
					answers: Object.fromEntries(
						Object.keys(body.questions).map(name => [
							name,
							{ type: "noul", noul: name === "candidate1" ? 0.1 : 0.9 },
						]),
					),
					usage: { input_tokens: 12, output_tokens: 3 },
				});
			}
			if (pathname === "/v1/embeddings") {
				call.body = await request.json();
				if (call.providerHeader !== "provider-private-header" || call.modelHeader !== "model-private-header") {
					return new Response("missing private headers", { status: 403 });
				}
				return Response.json({
					object: "list",
					model: "text-embedding-3-small",
					data: [{ object: "embedding", index: 0, embedding: [0.125, -0.25, 0.5] }],
					usage: { prompt_tokens: 3, total_tokens: 3 },
				});
			}
			return new Response("unexpected upstream route", { status: 404 });
		},
	});
	const brokerStorage = await AuthStorage.create(dir.join("broker.db"));
	const broker = startAuthBroker({
		storage: brokerStorage,
		bind: "127.0.0.1:0",
		bearerTokens: [BROKER_TOKEN],
		disableRefresher: true,
	});
	let gateway: GatewayProcess | undefined;
	try {
		if (options.typesafeViaBifrost) {
			await brokerStorage.credentials.set("typesafe", { type: "api_key", key: BROKER_TYPESAFE_KEY });
		}
		await Bun.write(
			dir.join("config.yml"),
			JSON.stringify({
				disabledProviders: options.disabled ? ["bifrost"] : [],
				modelRoles: { judge: "bifrost/native/judge" },
			}),
		);
		await Bun.write(dir.join(".omp", "judgment-rank.token"), RANK_TOKEN);
		await Bun.write(
			dir.join("models.yml"),
			JSON.stringify({
				providers: {
					bifrost: {
						baseUrl: `${upstream.url.origin}/v1`,
						api: "openai-completions",
						apiKey: UPSTREAM_KEY,
						headers: { "X-Provider-Secret": "!printf provider-private-header" },
						discovery: { type: "openai-models-list", bifrost: true },
						models: [
							{
								id: "vector/embed",
								requestModelId: "text-embedding-3-small",
								api: "openai-embeddings",
								headers: { "X-Model-Secret": "!printf model-private-header" },
							},
							{ id: "Opera/image", api: "openai-images" },
							{
								id: "native/judge",
								api: "typesafe",
								baseUrl: `${upstream.url.origin}/typesafe`,
								expectedResponseModelId: "jev-concrete-producer",
							},
							{ id: "team-gateway/native/configured", api: "openai-embeddings" },
							{ id: "bifrost/team-gateway/native/configured", api: "openai-embeddings" },
							{
								id: "innocent-alias",
								requestModelId: "bifrost/team-gateway/native/alias",
								api: "openai-embeddings",
							},
						],
					},
				},
			}),
		);
		gateway = await launchGateway(
			dir.path(),
			broker.url,
			flags,
			options.typesafeViaBifrost ? { TYPESAFE_BASE_URL: `${upstream.url.origin}/typesafe` } : {},
		);
		expect(brokerStorage.credentials.snapshot().credentials.map(entry => entry.provider)).toEqual(
			options.typesafeViaBifrost ? ["typesafe"] : [],
		);
		await run(gateway.url, calls);
	} finally {
		await gateway?.close();
		await broker.close();
		brokerStorage.close();
		await upstream.stop(true);
	}
}

function embeddingRequest(url: string, model: string) {
	return fetch(`${url}/v1/embeddings`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ model, input: "gateway input", dimensions: 3 }),
	});
}

function systemOneRequest(url: string, model: string) {
	return fetch(`${url}/v1/systemone`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model,
			state: { claim: "gateway input" },
			questions: { holds: { type: "noul", instructions: "Does the claim hold?" } },
		}),
	});
}

function toolRankRequest(url: string) {
	return fetch(`${url}/internal/judgment/tool-rank`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${RANK_TOKEN}` },
		body: JSON.stringify({
			version: 1,
			revision: "configured-upstream",
			query: "Read CPU metrics",
			candidates: [
				{ id: "metrics", server: "Netdata", name: "query", description: "Read metrics", parameters: ["chart"] },
				{ id: "restart", server: "Deploy", name: "restart", description: "Restart an app", parameters: ["uuid"] },
			],
		}),
	});
}

describe("auth-gateway serve configured upstream opt-in", () => {
	test("judges tool-rank on the trusted Bifrost upstream but never lists or routes Bifrost for clients", async () => {
		await withGateway(
			["--config-provider=bifrost", "--config-provider=bifrost"],
			{ typesafeViaBifrost: true },
			async (url, calls) => {
				const catalogResponse = await fetch(`${url}/v1/models`);
				expect(catalogResponse.status).toBe(200);
				const catalogText = await catalogResponse.text();
				const catalog = JSON.parse(catalogText) as { data: Array<{ id: string }> };
				const ids = catalog.data.map(model => model.id);
				expect(ids.filter(id => id.startsWith("bifrost/"))).toEqual([]);
				// A broker provider whose base URL is the Bifrost deployment routes into Bifrost too.
				expect(ids.filter(id => id.startsWith("typesafe/"))).toEqual([]);
				for (const secret of [
					UPSTREAM_KEY,
					"provider-private-header",
					"model-private-header",
					"headers",
					"baseUrl",
					"team-gateway/",
				]) {
					expect(catalogText).not.toContain(secret);
				}
				for (const id of [
					"bifrost/vector/embed",
					"vector/embed",
					"bifrost/team-gateway/native/configured",
					"bifrost/bifrost/team-gateway/native/configured",
					"bifrost/team-gateway/native/discovered",
					"bifrost/bifrost/team-gateway/native/discovered",
					"bifrost/innocent-alias",
				]) {
					expect((await embeddingRequest(url, id)).status).toBe(404);
				}
				for (const id of ["bifrost/native/judge", "native/judge", "typesafe/jev-1.14.0"]) {
					expect((await systemOneRequest(url, id)).status).toBe(404);
				}
				expect(calls.filter(call => call.path === "/v1/embeddings" || call.path.endsWith("/systemone"))).toEqual(
					[],
				);

				const rank = await toolRankRequest(url);
				expect(rank.status).toBe(200);
				expect(await rank.json()).toMatchObject({
					route: "bifrost/native/judge",
					provider: "bifrost",
					model: "jev-concrete-producer",
					candidates: [
						{ id: "metrics", relevance: 0.9 },
						{ id: "restart", relevance: 0.1 },
					],
				});
				expect(calls.filter(call => call.path.endsWith("/systemone"))).toEqual([
					expect.objectContaining({
						path: "/typesafe/v1/systemone",
						authorization: `Bearer ${UPSTREAM_KEY}`,
						providerHeader: "provider-private-header",
					}),
				]);
			},
		);
	}, 60_000);

	test.each([
		{ label: "broker-only default", flags: [], disabled: false },
		{ label: "disabled configured provider", flags: ["--config-provider=bifrost"], disabled: true },
	])(
		"does not advertise or dispatch $label",
		async ({ flags, disabled }) => {
			await withGateway(flags, { disabled }, async (url, calls) => {
				const catalog = (await (await fetch(`${url}/v1/models`)).json()) as { data: Array<{ id: string }> };
				expect(catalog.data.some(model => model.id.startsWith("bifrost/"))).toBe(false);
				expect((await embeddingRequest(url, "bifrost/vector/embed")).status).toBe(404);
				expect(calls).toHaveLength(0);
			});
		},
		60_000,
	);
});
