/**
 * Native discovery fills missing effort metadata from the endpoint's exact
 * publishing host and model id. Explicit endpoint capabilities remain
 * authoritative; missing metadata stays unknown rather than borrowing a
 * foreign deployment's ladder.
 */
import { expect, test } from "bun:test";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	moonshotModelManagerOptions,
	novitaModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, ModelSpec } from "@oh-my-pi/pi-catalog/types";

const SHARED_CATALOG_URL = "https://models.dev/api.json";
const MOONSHOT_BASE_URL = "https://api.moonshot.ai/v1";
const MOONSHOT_MODELS_URL = `${MOONSHOT_BASE_URL}/models`;

const UNREVIEWED_ID = "nebula-9b-thinking";

function catalogRow(ladder?: string[]): Record<string, unknown> {
	return {
		tool_call: true,
		reasoning: true,
		modalities: { input: ["text"] },
		limit: { context: 131_072, output: 32_768 },
		cost: { input: 1, output: 2 },
		...(ladder && { reasoning_options: [{ type: "effort", values: ladder }] }),
	};
}

function stubFetch(
	routes: Record<string, unknown>,
	calls: string[],
	models: (string | { id: string; reasoning: boolean })[],
): FetchImpl {
	return (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		calls.push(url);
		if (url.startsWith(MOONSHOT_MODELS_URL)) {
			return Response.json({
				data: models.map(model => (typeof model === "string" ? { id: model, object: "model" } : model)),
			});
		}
		const payload = routes[url];
		return payload === undefined ? new Response("not found", { status: 404 }) : Response.json(payload);
	}) as FetchImpl;
}

function discover(fetchImpl: FetchImpl): Promise<readonly ModelSpec<"openai-completions">[] | null | undefined> {
	return Promise.resolve(
		moonshotModelManagerOptions({
			apiKey: "moonshot-test-key",
			baseUrl: MOONSHOT_BASE_URL,
			fetch: fetchImpl,
		}).fetchDynamicModels?.(),
	);
}

test("published tiers fill missing native effort metadata", async () => {
	const calls: string[] = [];
	const models = await discover(
		stubFetch(
			{ [SHARED_CATALOG_URL]: { moonshotai: { models: { [UNREVIEWED_ID]: catalogRow(["low", "high", "max"]) } } } },
			calls,
			[UNREVIEWED_ID],
		),
	);
	const model = models?.find(candidate => candidate.id === UNREVIEWED_ID);

	expect(model?.thinking).toEqual({ mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max] });
	expect(model?.reasoningEffortSupport).toBe("supported");
	// The shared catalog is the only source consulted.
	expect(calls.filter(url => url !== MOONSHOT_MODELS_URL)).toEqual([SHARED_CATALOG_URL]);
});

test("published tiers fill missing Novita effort metadata", async () => {
	const baseUrl = "https://api.novita.ai/openai/v1";
	const id = "acme/nebula-9b";
	const fetchImpl = (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url === `${baseUrl}/models`) {
			return Response.json({
				data: [
					{
						id,
						features: ["reasoning", "function-calling"],
						endpoints: ["chat/completions"],
						max_output_tokens: 32_768,
					},
				],
			});
		}
		return Response.json({ novita: { models: { [id]: catalogRow(["low", "high"]) } } });
	}) as FetchImpl;
	const models = await novitaModelManagerOptions({
		apiKey: "novita-test-key",
		baseUrl,
		fetch: fetchImpl,
	}).fetchDynamicModels?.();
	const model = models?.find(candidate => candidate.id === id);

	expect(model?.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
	expect(resolveModelPolicy(model!).thinking?.efforts).toEqual([Effort.Low, Effort.High]);
});

test("an explicit non-reasoning endpoint row vetoes published tiers", async () => {
	const id = "plain-chat-9b";
	const models = await discover(
		stubFetch(
			{ [SHARED_CATALOG_URL]: { moonshotai: { models: { [id]: catalogRow(["low", "high"]) } } } },
			[],
			[{ id, reasoning: false }],
		),
	);
	const model = models?.find(candidate => candidate.id === id);

	expect(model?.reasoning).toBe(false);
	expect(model?.reasoningEffortSupport).toBe("unsupported");
	expect(model?.thinking).toBeUndefined();
	expect(resolveModelPolicy(model!).thinking).toBeUndefined();
});

test("an unreachable catalog, or one that knows nothing about the id, leaves effort metadata unknown", async () => {
	const calls: string[] = [];
	const unreachable = await discover(stubFetch({}, calls, [UNREVIEWED_ID]));
	expect(calls).toContain(SHARED_CATALOG_URL);
	expect(unreachable?.find(candidate => candidate.id === UNREVIEWED_ID)?.thinking).toBeUndefined();

	const unknown = await discover(
		stubFetch(
			{ [SHARED_CATALOG_URL]: { moonshotai: { models: { "other-model": catalogRow(["low"]) } } } },
			[],
			[UNREVIEWED_ID],
		),
	);
	expect(unknown?.find(candidate => candidate.id === UNREVIEWED_ID)?.thinking).toBeUndefined();
});

test("a duplicated id takes the ladder its own host published", async () => {
	const models = await discover(
		stubFetch(
			{
				[SHARED_CATALOG_URL]: {
					// Listed first, so a bare-id index would hand this ladder to Moonshot.
					acme: { models: { [UNREVIEWED_ID]: catalogRow(["minimal", "low"]) } },
					moonshotai: { models: { [UNREVIEWED_ID]: catalogRow(["low", "high", "max"]) } },
				},
			},
			[],
			[UNREVIEWED_ID],
		),
	);

	expect(models?.find(candidate => candidate.id === UNREVIEWED_ID)?.thinking).toEqual({
		mode: "effort",
		efforts: [Effort.Low, Effort.High, Effort.Max],
	});
});

test("foreign full-id tiers cannot fill an unknown native row", async () => {
	const id = `acme/${UNREVIEWED_ID}`;
	const models = await discover(
		stubFetch(
			{
				[SHARED_CATALOG_URL]: {
					zeta: { models: { [id]: catalogRow(["minimal", "low"]) } },
					acme: { models: { [UNREVIEWED_ID]: catalogRow() } },
				},
			},
			[],
			[id],
		),
	);

	expect(models?.find(model => model.id === id)?.thinking).toBeUndefined();
});

test("a host row without an effort ladder blocks a foreign bare-id ladder", async () => {
	const models = await discover(
		stubFetch(
			{
				[SHARED_CATALOG_URL]: {
					acme: { models: { [UNREVIEWED_ID]: catalogRow(["low", "high"]) } },
					moonshotai: { models: { [UNREVIEWED_ID]: catalogRow() } },
				},
			},
			[],
			[UNREVIEWED_ID],
		),
	);
	expect(models?.find(model => model.id === UNREVIEWED_ID)?.thinking).toBeUndefined();
});

test("concurrent discovery refreshes share one catalog request", async () => {
	const calls: string[] = [];
	const fetchImpl = stubFetch(
		{ [SHARED_CATALOG_URL]: { moonshotai: { models: { [UNREVIEWED_ID]: catalogRow(["low", "high"]) } } } },
		calls,
		[UNREVIEWED_ID],
	);

	const refreshes = await Promise.all([discover(fetchImpl), discover(fetchImpl)]);

	expect(calls.filter(url => url === SHARED_CATALOG_URL)).toHaveLength(1);
	for (const models of refreshes) {
		expect(models?.find(candidate => candidate.id === UNREVIEWED_ID)?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High],
		});
	}
});

test("isolates published ladders by fetch implementation", async () => {
	const callsA: string[] = [];
	const callsB: string[] = [];
	const fetchA = stubFetch(
		{ [SHARED_CATALOG_URL]: { moonshotai: { models: { [UNREVIEWED_ID]: catalogRow(["low"]) } } } },
		callsA,
		[UNREVIEWED_ID],
	);
	const fetchB = stubFetch(
		{ [SHARED_CATALOG_URL]: { moonshotai: { models: { [UNREVIEWED_ID]: catalogRow(["high"]) } } } },
		callsB,
		[UNREVIEWED_ID],
	);
	const [modelsA, modelsB] = await Promise.all([discover(fetchA), discover(fetchB)]);
	expect(modelsA?.find(model => model.id === UNREVIEWED_ID)?.thinking).toEqual({
		mode: "effort",
		efforts: [Effort.Low],
	});
	expect(modelsB?.find(model => model.id === UNREVIEWED_ID)?.thinking).toEqual({
		mode: "effort",
		efforts: [Effort.High],
	});
	expect(callsA.filter(url => url === SHARED_CATALOG_URL)).toHaveLength(1);
	expect(callsB.filter(url => url === SHARED_CATALOG_URL)).toHaveLength(1);
});
