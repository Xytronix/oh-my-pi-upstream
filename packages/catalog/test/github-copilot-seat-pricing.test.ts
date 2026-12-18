import { describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { githubCopilotModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

interface PriceTier {
	context_max?: number;
	input_price: number;
	output_price: number;
	cache_price: number;
}

interface BilledEntry {
	id: string;
	name: string;
	capabilities: { type: "chat"; limits?: { max_context_window_tokens: number; max_output_tokens: number } };
	billing: { token_prices: { default: PriceTier; long_context?: PriceTier } };
}

function billedEntry(id: string, inputPrice: number, outputPrice: number, cachePrice = 0): BilledEntry {
	return {
		id,
		name: id,
		capabilities: { type: "chat" },
		billing: {
			token_prices: { default: { input_price: inputPrice, output_price: outputPrice, cache_price: cachePrice } },
		},
	};
}

/** Entry with a 200K default tier and a long-context tier, as served under `X-GitHub-Api-Version` >= 2026-06-01. */
function tieredEntry(id: string, defaultTier: [number, number], longTier: [number, number]): BilledEntry {
	return {
		id,
		name: id,
		capabilities: { type: "chat", limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 64_000 } },
		billing: {
			token_prices: {
				default: {
					context_max: 200_000,
					input_price: defaultTier[0],
					output_price: defaultTier[1],
					cache_price: 0,
				},
				long_context: { context_max: 936_000, input_price: longTier[0], output_price: longTier[1], cache_price: 0 },
			},
		},
	};
}

async function discover(entries: BilledEntry[]) {
	const options = githubCopilotModelManagerOptions({
		apiKey: "copilot-test-key",
		fetch: async () => Response.json({ data: entries }),
	});
	return new Map(((await options.fetchDynamicModels?.()) ?? []).map(model => [model.id, model]));
}

const UNKNOWN = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true as const };

describe("github-copilot seat pricing", () => {
	it("prices a seat-included 0/0 billing tier from its reference or first-party peer, or leaves it unknown", async () => {
		const peer = getBundledModel("openai", "gpt-4o-2024-08-06");
		const reference = getBundledModel("github-copilot", "claude-opus-4.8");
		const models = await discover([
			billedEntry("gpt-4o-2024-08-06", 0, 0),
			billedEntry("claude-opus-4.8", 0, 0),
			billedEntry("exec-agent-a", 0, 0),
			billedEntry("exec-agent-b", 0, 0, 50),
		]);

		expect(models.get("gpt-4o-2024-08-06")?.cost).toEqual({
			input: peer?.cost.input,
			output: peer?.cost.output,
			cacheRead: peer?.cost.cacheRead,
			cacheWrite: peer?.cost.cacheWrite,
		});
		// The reference's own cache-write rate must not let a 0/0 quote erase its token rates.
		expect(models.get("claude-opus-4.8")?.cost).toMatchObject({
			input: reference?.cost.input,
			output: reference?.cost.output,
			cacheRead: reference?.cost.cacheRead,
			cacheWrite: reference?.cost.cacheWrite,
		});
		expect(models.get("exec-agent-a")?.cost).toEqual(UNKNOWN);
		// A quoted cache price is a published rate, not a seat placeholder.
		expect(models.get("exec-agent-b")?.cost).toEqual({ input: 0, output: 0, cacheRead: 0.5, cacheWrite: 0 });
	});

	it("never publishes a 0/0 long-context tier as free while a quoted long tier keeps its rate", async () => {
		const peer = getBundledModel("openai", "gpt-4o-2024-08-06");
		const models = await discover([
			tieredEntry("gpt-4o-2024-08-06", [0, 0], [0, 0]),
			tieredEntry("exec-agent-a", [0, 0], [0, 0]),
			tieredEntry("claude-opus-5", [500, 2500], [1000, 5000]),
		]);

		expect(models.get("gpt-4o-2024-08-06-1m")?.cost).toEqual({
			input: peer?.cost.input,
			output: peer?.cost.output,
			cacheRead: peer?.cost.cacheRead,
			cacheWrite: peer?.cost.cacheWrite,
		});
		expect(models.get("exec-agent-a-1m")?.cost).toEqual(UNKNOWN);
		expect(models.get("claude-opus-5-1m")?.cost).toMatchObject({ input: 10, output: 50, cacheRead: 0 });
		expect(models.get("claude-opus-5-1m")?.cost.unknown).toBeUndefined();
	});
});
