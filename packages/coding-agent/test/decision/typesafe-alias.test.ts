import { expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ChainJudge, JudgmentCache } from "../../src/judgment";
import { migrateJudgmentCache } from "../../src/judgment/cache-migration";
import { decide, type DecisionEntryContext } from "../../src/decision";
import { cfgDecisionBackend, cfgDecisionManualMode } from "../../src/decision/settings";
import { cfgRetryFallbackChains } from "../../src/session/settings";
import { documentedResponse, roleFixture, type RoleFixtureContext } from "./backend-fixtures";
import { testPolicy, testState } from "./fixtures";

function entry(fixture: RoleFixtureContext): DecisionEntryContext {
	cfgDecisionBackend.set(fixture.settings, "typesafe");
	cfgDecisionManualMode.set(fixture.settings, "suggest");
	return {
		settings: fixture.settings,
		modelRegistry: fixture.modelRegistry,
		sessionId: "alias-test",
		generation: 1,
		sequence: 1,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
	};
}

for (const selector of ["jev-latest", "jev-preview"]) {
	it(`${selector} accepts a concrete response identity without rewriting provenance`, async () => {
		using fixture = await roleFixture(() => Response.json(documentedResponse), { id: selector });
		const result = await fixture.evaluate();
		expect(result.results.department.answer?.kind).toBe("choice");
		expect(result.provenance.modelVersion).toBe("jev-1.13.0");
	});
}

function answer(model: string, choice: string) {
	return Response.json({
		model,
		answers: {
			pick: {
				type: "choice",
				choice,
				confidence: 0.9,
				probabilities: { a: choice === "a" ? 0.95 : 0.05, b: choice === "b" ? 0.95 : 0.05 },
			},
		},
		usage: { input_tokens: 10, output_tokens: 1 },
	});
}

it("does not cache a floating alias across concrete version changes", async () => {
	let calls = 0;
	using fixture = await roleFixture(() => {
		calls++;
		return answer(calls === 1 ? "jev-1.13.0" : "jev-1.14.0", calls === 1 ? "a" : "b");
	});
	const ctx = entry(fixture);
	const first = await decide(testPolicy(), "fixture", ctx);
	const second = await decide(testPolicy(), "fixture", ctx);
	const third = await decide(testPolicy(), "fixture", ctx);
	expect(first.proposed).toBe("cand-a");
	expect(second.proposed).toBe("cand-b");
	expect(third.result?.provenance.cacheHit).toBe(false);
	expect(second.result?.provenance.modelVersion).toBe("jev-1.14.0");
	expect(calls).toBe(3);
});

it("invalidates a cached native judgment when the configured judge model changes", async () => {
	let calls = 0;
	using fixture = await roleFixture(
		async req => {
			calls++;
			const { model } = (await req.json()) as { model: string };
			return answer(model, model === "native-a" ? "a" : "b");
		},
		{ id: "native-a" },
	);
	const ctx = entry(fixture);
	const first = await decide(testPolicy(), "fixture", ctx);
	const cached = await decide(testPolicy(), "fixture", ctx);
	fixture.modelRegistry.registerProvider(fixture.model.provider, {
		baseUrl: fixture.model.baseUrl,
		api: "typesafe",
		apiKey: "local-test-key",
		models: [fixture.model, { ...fixture.model, id: "native-b" }],
	});
	fixture.settings.setModelRole("judge", `${fixture.model.provider}/native-b`);
	const changed = await decide(testPolicy(), "fixture", ctx);
	expect(first.proposed).toBe("cand-a");
	expect(cached.result?.provenance.cacheHit).toBe(true);
	expect(changed.proposed).toBe("cand-b");
	expect(changed.result?.provenance.cacheHit).toBe(false);
	expect(calls).toBe(2);
});

it("rejects a different response model for a pinned native role", async () => {
	using fixture = await roleFixture(() => Response.json({ ...documentedResponse, model: "jev-1.14.0" }), {
		id: "jev-1.13.0",
	});
	const result = await fixture.evaluate();
	expect(result.results.department.answer).toBeUndefined();
	expect(result.error).toMatchObject({ kind: "validation", code: "model-mismatch" });
});

it("accepts the model a Bifrost routing rule served for a logical judge alias, without caching it", async () => {
	let calls = 0;
	using fixture = await roleFixture(
		() => {
			calls++;
			const response = answer("decision-model", "a");
			response.headers.set("x-bifrost-routing-info-requested-model", "judge");
			response.headers.set("x-bifrost-routing-info-provider", "typesafe");
			response.headers.set("x-bifrost-routing-info-model", "decision-model");
			return response;
		},
		{ id: "judge", gateway: "bifrost" },
	);
	const ctx = entry(fixture);
	const first = await decide(testPolicy(), "fixture", ctx);
	const second = await decide(testPolicy(), "fixture", ctx);
	expect(first.proposed).toBe("cand-a");
	expect(first.result?.provenance).toMatchObject({
		modelVersion: "decision-model",
		gatewayRoute: { provider: "typesafe", model: "decision-model" },
	});
	expect(second.result?.provenance.cacheHit).toBe(false);
	expect(calls).toBe(2);
});

for (const returned of ["unrelated-model", "", undefined]) {
	it(`rejects an invalid resolved alias identity ${String(returned)}`, async () => {
		using fixture = await roleFixture(() => Response.json({ ...documentedResponse, model: returned }));
		const result = await fixture.evaluate();
		expect(result.results.department.answer).toBeUndefined();
		expect(result.error?.code).toBe("model-mismatch");
	});
}

it("keeps a nested native alias uncached and validates its declared producer, not its wire selector", async () => {
	let calls = 0;
	const wireModels: string[] = [];
	using fixture = await roleFixture(
		async req => {
			calls++;
			const body = await req.json();
			if (typeof body !== "object" || body === null || !("model" in body) || typeof body.model !== "string") {
				throw new Error("Expected a wire model");
			}
			wireModels.push(body.model);
			return answer(calls === 1 ? "jev-1.13.0" : "jev-1.14.0", calls === 1 ? "a" : "b");
		},
		{
			id: "team-gateway/bifrost/vendor/alias",
			requestModelId: "team-gateway/bifrost/vendor/alias",
			expectedResponseModelId: "jev-preview",
		},
	);
	const ctx = entry(fixture);
	const first = await decide(testPolicy(), "fixture", ctx);
	const second = await decide(testPolicy(), "fixture", ctx);
	expect(first.proposed).toBe("cand-a");
	expect(second.proposed).toBe("cand-b");
	expect(second.result?.provenance).toMatchObject({
		backend: "typesafe",
		modelVersion: "jev-1.14.0",
		cacheHit: false,
	});
	expect(wireModels).toEqual([fixture.model.requestModelId!, fixture.model.requestModelId!]);
});

it("rejects an undeclared producer even when it equals the nested routing selector", async () => {
	const route = "team-gateway/bifrost/vendor/pinned";
	using fixture = await roleFixture(() => Response.json({ ...documentedResponse, model: route }), {
		id: route,
		requestModelId: route,
		expectedResponseModelId: "jev-1.13.0",
	});
	const result = await fixture.evaluate();
	expect(result.results.department.answer).toBeUndefined();
	expect(result.error).toMatchObject({ kind: "validation", code: "model-mismatch" });
});

it("bypasses the persistent native answer cache for a nested rolling alias", async () => {
	let calls = 0;
	using fixture = await roleFixture(
		() => {
			calls++;
			return answer(calls === 1 ? "jev-1.13.0" : "jev-1.14.0", calls === 1 ? "a" : "b");
		},
		{
			id: "team-gateway/bifrost/vendor/alias",
			requestModelId: "team-gateway/bifrost/vendor/alias",
			expectedResponseModelId: "jev-preview",
		},
	);
	using temp = TempDir.createSync("@omp-native-proxy-cache-");
	const cache = JudgmentCache.open(`${temp.path()}/judgment.db`);
	try {
		const judge = new ChainJudge({
			settings: fixture.settings,
			registry: fixture.modelRegistry,
			purpose: "test",
			cache,
		});
		const request = {
			state: "same state",
			questions: { pick: { type: "choice" as const, instructions: "Pick one", criteria: { a: "A", b: "B" } } },
		};
		const first = await judge.judge(request);
		const second = await judge.judge(request);
		expect(first.model).toBe("jev-1.13.0");
		expect(second.model).toBe("jev-1.14.0");
		expect(second.requestedModel).toBe("team-gateway/bifrost/vendor/alias");
		expect(second.confidenceKind).toBe("distribution");
		expect(second.answers.pick.choice).toBe("b");
		expect(calls).toBe(2);
	} finally {
		cache.close();
	}
});

it("invalidates a pinned decision when its wire route changes without changing the producer", async () => {
	let calls = 0;
	using fixture = await roleFixture(
		async req => {
			calls++;
			const body = await req.json();
			if (typeof body !== "object" || body === null || !("model" in body) || typeof body.model !== "string") {
				throw new Error("Expected a wire model");
			}
			return answer("jev-1.13.0", body.model === "proxy/native-a" ? "a" : "b");
		},
		{
			id: "native-route",
			requestModelId: "proxy/native-a",
			expectedResponseModelId: "jev-1.13.0",
		},
	);
	const ctx = entry(fixture);
	const first = await decide(testPolicy(), "fixture", ctx);
	const cached = await decide(testPolicy(), "fixture", ctx);
	fixture.modelRegistry.registerProvider(fixture.model.provider, {
		baseUrl: fixture.model.baseUrl,
		api: fixture.model.api,
		apiKey: "local-test-key",
		models: [{ ...fixture.model, requestModelId: "proxy/native-b" }],
	});
	const changed = await decide(testPolicy(), "fixture", ctx);
	expect(first.proposed).toBe("cand-a");
	expect(cached.result?.provenance.cacheHit).toBe(true);
	expect(changed.proposed).toBe("cand-b");
	expect(changed.result?.provenance).toMatchObject({ modelVersion: "jev-1.13.0", cacheHit: false });
	expect(calls).toBe(2);
});

it("migrates legacy answer caches without breaking rollback readers or trusting legacy rows and overwrites", async () => {
	let calls = 0;
	using fixture = await roleFixture(
		() => {
			calls++;
			return answer("jev-1.13.0", "b");
		},
		{
			id: "team-gateway/bifrost/vendor/pinned",
			requestModelId: "team-gateway/bifrost/vendor/pinned",
			expectedResponseModelId: "jev-1.13.0",
		},
	);
	using temp = TempDir.createSync("@omp-native-legacy-cache-");
	const dbPath = `${temp.path()}/judgment.db`;
	using legacyDb = new Database(dbPath);
	// The previous binary's schema and writer omit producer metadata.
	legacyDb.run(`
CREATE TABLE states (id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE oracle (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	state TEXT NOT NULL REFERENCES states(id),
	model TEXT NOT NULL,
	name TEXT NOT NULL,
	type TEXT NOT NULL,
	instruction TEXT NOT NULL,
	criteria TEXT NOT NULL,
	answer TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	UNIQUE (state, model, name, type, instruction, criteria)
);
CREATE TABLE usage (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	state TEXT NOT NULL REFERENCES states(id),
	results TEXT NOT NULL,
	provider TEXT NOT NULL,
	model TEXT NOT NULL,
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	price REAL NOT NULL,
	created_at INTEGER NOT NULL
);`);
	const request = {
		state: "same state",
		questions: { pick: { type: "choice" as const, instructions: "Pick one", criteria: { a: "A", b: "B" } } },
	};
	const state = JSON.stringify(request.state);
	const stateId = new Bun.CryptoHasher("sha256").update(state).digest("hex");
	legacyDb.prepare("INSERT INTO states (id, state, created_at) VALUES (?, ?, ?)").run(stateId, state, 0);
	using legacyUpsert = legacyDb.prepare(`
INSERT INTO oracle (state, model, name, type, instruction, criteria, answer, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (state, model, name, type, instruction, criteria)
DO UPDATE SET answer = excluded.answer, created_at = excluded.created_at`);
	const legacyAnswer = [
		stateId,
		`${fixture.model.provider}/${fixture.model.id}`,
		"pick",
		"choice",
		request.questions.pick.instructions,
		JSON.stringify(request.questions.pick.criteria),
		JSON.stringify({ type: "choice", choice: "a" }),
		0,
	] as const;
	legacyUpsert.run(...legacyAnswer);
	const cache = JudgmentCache.open(dbPath);
	try {
		// Rollback binaries keep reading their own v1 table until maintenance drains it.
		expect(JSON.parse(legacyDb.query<{ answer: string }, []>("SELECT answer FROM oracle").get()!.answer).choice).toBe(
			"a",
		);
		await migrateJudgmentCache(dbPath);
		expect(legacyDb.query("SELECT 1 FROM sqlite_schema WHERE name='oracle'").get()).toBeNull();
		const judge = new ChainJudge({
			settings: fixture.settings,
			registry: fixture.modelRegistry,
			purpose: "test",
			cache,
		});
		const first = await judge.judge(request);
		const cached = await judge.judge(request);
		expect(first.answers.pick.choice).toBe("b");
		expect(cached.answers.pick.choice).toBe("b");
		expect(cached.model).toBe("jev-1.13.0");
		expect(cached.requestedModel).toBe("team-gateway/bifrost/vendor/pinned");
		// The migrated legacy answer carries no producer, so it was never served.
		expect(calls).toBe(1);

		// A writer without producer metadata overwrites only the raw answer.
		legacyDb.run("UPDATE judgment_answer SET answer = ?", [legacyAnswer[6]]);
		const refreshed = await judge.judge(request);
		const recached = await judge.judge(request);
		expect(refreshed.answers.pick.choice).toBe("b");
		expect(recached.answers.pick.choice).toBe("b");
		expect(recached.model).toBe("jev-1.13.0");
		expect(calls).toBe(2);
	} finally {
		cache.close();
	}
});

it("does not reuse a decision across image bytes or per-request header options", async () => {
	const light = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY5kAAAAASUVORK5CYII=";
	const red = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
	let calls = 0;
	using fixture = await roleFixture(
		async req => {
			calls++;
			const body = (await req.json()) as { assets: Record<string, { data_base64: string }> };
			const isRed = body.assets["fixture-photo"].data_base64 === red;
			const invert = req.headers.get("x-invert") === "true";
			return answer("jev-1.14.0", isRed !== invert ? "b" : "a");
		},
		{ id: "image-decision-route", expectedResponseModelId: "jev-1.14.0" },
	);
	const ctx = entry(fixture);
	ctx.headers = { "TypeSafe-Danger-Zone-Images": "true" };
	ctx.assets = { "fixture-photo": { format: "png", data_base64: light } };
	const policy = testPolicy({ buildState: () => testState({ photo: "fixture-photo" }) });
	const first = await decide(policy, "fixture", ctx);
	const cached = await decide(policy, "fixture", ctx);
	ctx.assets = { "fixture-photo": { format: "png", data_base64: red } };
	const changedImage = await decide(policy, "fixture", ctx);
	ctx.headers = { ...ctx.headers, "X-Invert": "false", "x-invert": "true" };
	const changedOptions = await decide(policy, "fixture", ctx);
	const recached = await decide(policy, "fixture", ctx);
	ctx.headers = { "TypeSafe-Danger-Zone-Images": "true", "x-invert": "true", "X-Invert": "false" };
	const reorderedOptions = await decide(policy, "fixture", ctx);
	expect(first.proposed).toBe("cand-a");
	expect(cached.result?.provenance.cacheHit).toBe(true);
	expect(changedImage.proposed).toBe("cand-b");
	expect(changedImage.result?.provenance.cacheHit).toBe(false);
	expect(changedOptions.proposed).toBe("cand-a");
	expect(changedOptions.result?.provenance.cacheHit).toBe(false);
	expect(recached.result?.provenance.cacheHit).toBe(true);
	expect(reorderedOptions.proposed).toBe("cand-b");
	expect(reorderedOptions.result?.provenance.cacheHit).toBe(false);
	expect(calls).toBe(4);
});

it("keeps image cache misses and option changes valid without rebilling cached image questions", async () => {
	let calls = 0;
	let imageQuestions = 0;
	using fixture = await roleFixture(
		async req => {
			calls++;
			const body = (await req.json()) as { assets?: unknown; questions: Record<string, unknown> };
			if (body.assets && !("pick" in body.questions)) return new Response(null, { status: 400 });
			const answers: Record<string, unknown> = {};
			if ("pick" in body.questions) {
				imageQuestions++;
				answers.pick = { type: "choice", choice: "a", probabilities: { a: 0.95, b: 0.05 }, confidence: 0.9 };
			}
			if ("extra" in body.questions) {
				answers.extra = { type: "noul", noul: req.headers.get("x-invert") === "true" ? 0.25 : 0.75 };
			}
			return Response.json({ model: "jev-1.14.0", answers, usage: { input_tokens: 10, output_tokens: 1 } });
		},
		{ id: "image-cache-route", expectedResponseModelId: "jev-1.14.0" },
	);
	using temp = TempDir.createSync("@omp-image-cache-");
	const cache = JudgmentCache.open(`${temp.path()}/judgment.db`);
	try {
		const judge = new ChainJudge({
			settings: fixture.settings,
			registry: fixture.modelRegistry,
			purpose: "test",
			cache,
		});
		const request = {
			state: "same state",
			assets: {
				"fixture-photo": {
					format: "png" as const,
					data_base64:
						"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY5kAAAAASUVORK5CYII=",
				},
			},
			questions: {
				pick: { type: "choice" as const, instructions: "Inspect fixture-photo", criteria: { a: "A", b: "B" } },
			},
		};
		const options = { headers: { "TypeSafe-Danger-Zone-Images": "true" } };
		await judge.judge(request, options);
		const extended = {
			...request,
			questions: { ...request.questions, extra: { type: "noul" as const, instructions: "Is the text relevant?" } },
		};
		const partial = await judge.judge(extended, options);
		const cached = await judge.judge(extended, options);
		expect(partial.answers.pick.choice).toBe("a");
		expect(partial.answers.extra.noul).toBe(0.75);
		expect(cached.answers.extra.noul).toBe(0.75);
		expect(calls).toBe(2);
		expect(imageQuestions).toBe(1);
		const changed = await judge.judge(extended, {
			headers: { ...options.headers, "X-Invert": "false", "x-invert": "true" },
		});
		expect(changed.answers.extra.noul).toBe(0.25);
		expect(calls).toBe(3);
		const reordered = await judge.judge(extended, {
			headers: { ...options.headers, "x-invert": "true", "X-Invert": "false" },
		});
		expect(reordered.answers.extra.noul).toBe(0.75);
		expect(calls).toBe(4);
	} finally {
		cache.close();
	}
});

it("does not freeze a moving fallback alias behind a pinned primary cache identity", async () => {
	let fallbackCalls = 0;
	using primary = await roleFixture(() => new Response(null, { status: 422 }), { id: "native-primary" });
	using backup = await roleFixture(
		() => {
			fallbackCalls++;
			return answer(fallbackCalls === 1 ? "jev-1.13.0" : "jev-1.14.0", fallbackCalls === 1 ? "a" : "b");
		},
		{ provider: "moving-backup", id: "jev-preview" },
	);
	primary.authStorage.keys.setRuntime(backup.model.provider, "local-test-key");
	primary.modelRegistry.registerProvider(backup.model.provider, {
		baseUrl: backup.model.baseUrl,
		api: backup.model.api,
		apiKey: "local-test-key",
		models: [backup.model],
	});
	cfgRetryFallbackChains.set(primary.settings, { judge: [`${backup.model.provider}/${backup.model.id}`] });
	const ctx = entry(primary);
	const first = await decide(testPolicy(), "fixture", ctx);
	const second = await decide(testPolicy(), "fixture", ctx);
	expect(first.proposed).toBe("cand-a");
	expect(second.proposed).toBe("cand-b");
	expect(second.result?.provenance).toMatchObject({ modelVersion: "jev-1.14.0", cacheHit: false });
	expect(fallbackCalls).toBe(2);
});
