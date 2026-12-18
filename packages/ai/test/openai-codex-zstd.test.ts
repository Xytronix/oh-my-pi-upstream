import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { resetRequestCompressionForTesting } from "@oh-my-pi/pi-ai/utils/request-compression";
import { withEnv } from "./helpers";
import {
	createCodexTestContext,
	createCodexTestToken,
	createCompletedCodexSse,
	createSseTestModel,
	installCodexTestHooks,
} from "./helpers/tai5";

installCodexTestHooks();
afterEach(() => resetRequestCompressionForTesting());

// A fixed replacement payload pins the wire body so the serialized JSON is byte-deterministic across
// the compress/decompress round-trip, and keeps it above the 1 KiB compression floor.
const PLAIN = JSON.stringify({
	model: "gpt-5.3-codex-spark",
	stream: true,
	input: [{ role: "user", content: [{ type: "input_text", text: "Say hello" }] }],
	prompt_cache_key: "zstd-test-cache-key",
	instructions: "Be helpful. ".repeat(100),
});

interface CapturedRequest {
	body: RequestInit["body"];
	headers: Headers;
}

/** Streams one turn answering each request with the next status (the last repeats). */
async function run(
	opts: { compression?: string; baseUrl?: string; statuses?: number[] } = {},
): Promise<CapturedRequest[]> {
	const { statuses = [200] } = opts;
	const captured: CapturedRequest[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		captured.push({ body: init?.body, headers: new Headers(init?.headers) });
		const status = statuses[Math.min(captured.length, statuses.length) - 1]!;
		return status === 200
			? new Response(createCompletedCodexSse("Hello"), { headers: { "content-type": "text/event-stream" } })
			: new Response("unsupported content encoding", { status, headers: { "content-type": "text/plain" } });
	};
	await withEnv({ PI_REQUEST_COMPRESSION: opts.compression }, async () => {
		const result = await streamOpenAICodexResponses(createSseTestModel(opts.baseUrl), createCodexTestContext(), {
			apiKey: createCodexTestToken(),
			fetch,
			onPayload: async () => JSON.parse(PLAIN),
		}).result();
		expect(result.stopReason).toBe("stop");
	});
	return captured;
}

function expectZstd({ body, headers }: CapturedRequest): void {
	expect(headers.get("content-encoding")).toBe("zstd");
	if (!(body instanceof Uint8Array)) throw new Error("expected a compressed binary body");
	expect(new TextDecoder().decode(Bun.zstdDecompressSync(body))).toBe(PLAIN);
}

function expectPlain({ body, headers }: CapturedRequest): void {
	expect(headers.has("content-encoding")).toBe(false);
	expect(headers.get("content-type")).toContain("application/json");
	expect(body).toBe(PLAIN);
}

describe("codex SSE request body zstd compression", () => {
	it("compresses the request body with zstd and sets content-encoding by default", async () => {
		const [request] = await run();
		expectZstd(request!);
		expect(request!.headers.get("content-type")).toContain("application/json");
	});

	it.each<[string, () => Promise<CapturedRequest[]>]>([
		["PI_REQUEST_COMPRESSION=0", () => run({ compression: "0" })],
		["a custom Codex-compatible endpoint", () => run({ baseUrl: "https://relay.example/v1" })],
		[
			"local compression fails",
			() => {
				vi.spyOn(Bun, "zstdCompress").mockRejectedValue(new Error("zstd unavailable"));
				return run();
			},
		],
	])("sends plain JSON without content-encoding for %s", async (_label, send) => {
		const requests = await send();
		expect(requests).toHaveLength(1);
		expectPlain(requests[0]!);
	});

	it.each([400, 415])("retries once with plain JSON when an official endpoint rejects zstd with %d", async status => {
		const [compressed, plain, ...rest] = await run({ statuses: [status, 200] });
		expectZstd(compressed!);
		expectPlain(plain!);
		expect(rest).toEqual([]);
	});

	it("replays the compressed bytes on transient HTTP retries", async () => {
		const requests = await run({ statuses: [500, 200] });
		expect(requests).toHaveLength(2);
		for (const request of requests) expectZstd(request);
	});

	it.each([
		["compressed", "An amended system instruction. ".repeat(100)],
		["plain", "An amended system instruction."],
	] as const)(
		"serves an async payload replacement before compression (%s)",
		async (encoding, replacementInstructions) => {
			await withEnv({ PI_REQUEST_COMPRESSION: undefined }, async () => {
				let body: RequestInit["body"];
				let headers: Headers | undefined;
				let hooks = 0;
				const context = createCodexTestContext();
				// Cross the compression floor in either direction after the hook runs.
				if (encoding === "plain") context.systemPrompt = ["An original system instruction. ".repeat(100)];
				const result = await streamOpenAICodexResponses(createSseTestModel(), context, {
					apiKey: createCodexTestToken(),
					reasoning: "high",
					onPayload: async payload => {
						hooks++;
						// The base instructions ride in a leading developer message of `input`;
						// the replacement drops that message so the body size follows the new text.
						const { input, ...rest } = payload as { input: Array<{ role?: string }> };
						return {
							...rest,
							input: input.filter(item => item.role !== "developer"),
							instructions: replacementInstructions,
						};
					},
					fetch: async (_input, init) => {
						body = init?.body;
						headers = new Headers(init?.headers);
						return new Response(createCompletedCodexSse("approved replacement"), {
							headers: { "content-type": "text/event-stream" },
						});
					},
				}).result();
				expect(result.stopReason).toBe("stop");
				let json: string;
				if (encoding === "compressed") {
					expect(headers?.get("content-encoding")).toBe("zstd");
					if (!(body instanceof Uint8Array)) throw new Error("expected a compressed binary body");
					json = new TextDecoder().decode(Bun.zstdDecompressSync(body));
				} else {
					expect(headers?.has("content-encoding")).toBe(false);
					if (typeof body !== "string") throw new Error("expected a plain JSON body");
					json = body;
				}
				expect(JSON.parse(json)).toMatchObject({
					model: "gpt-5.3-codex-spark",
					reasoning: { effort: "high" },
					instructions: replacementInstructions,
				});
				expect(hooks).toBe(1);
			});
		},
	);

	it("retains ordinary thenable payload replacement behavior", async () => {
		await withEnv({ PI_REQUEST_COMPRESSION: undefined }, async () => {
			let body: RequestInit["body"];
			let thenCalls = 0;
			const result = await streamOpenAICodexResponses(createSseTestModel(), createCodexTestContext(), {
				apiKey: createCodexTestToken(),
				onPayload: () => ({
					// oxlint-disable-next-line unicorn/no-thenable -- Deliberate fixture preserves ordinary hook assimilation.
					then(resolve: (payload: unknown) => void) {
						thenCalls++;
						resolve(JSON.parse(PLAIN));
					},
				}),
				fetch: async (_input, init) => {
					body = init?.body;
					return new Response(createCompletedCodexSse("ordinary response"), {
						headers: { "content-type": "text/event-stream" },
					});
				},
			}).result();
			expect(result.stopReason).toBe("stop");
			if (!(body instanceof Uint8Array)) throw new Error("expected a compressed binary body");
			expect(new TextDecoder().decode(Bun.zstdDecompressSync(body))).toBe(PLAIN);
			expect(thenCalls).toBe(1);
		});
	});
});
