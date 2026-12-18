import { describe, expect, it } from "bun:test";
import { cfgRetryFallbackChains } from "../../src/session/settings";
import { classifyBreakerSignal } from "../../src/decision/breaker";
import { context, documentedRequest, documentedResponse, request, roleFixture } from "./backend-fixtures";

const success = () => Response.json(documentedResponse);

describe("TypeSafe judge-role decision backend", () => {
	it("sends the System One contract and maps typed answers and usage", async () => {
		let body: unknown;
		let authorization: string | null = null;
		let pathname = "";
		using fixture = await roleFixture(async req => {
			body = await req.json();
			authorization = req.headers.get("authorization");
			pathname = new URL(req.url).pathname;
			return success();
		});
		const result = await fixture.evaluate();
		expect(body).toEqual(documentedRequest);
		expect(pathname).toBe("/v1/systemone");
		expect(String(authorization)).toBe("Bearer local-test-key");
		expect(result.results.department.answer).toEqual({
			kind: "choice",
			candidateId: "internal-technical",
			probabilities: { billing: 0.08, technical: 0.85, sales: 0.07 },
			confidence: 0.82,
			confidenceKind: "distribution",
		});
		expect(result.results.bug_severity.answer).toEqual({
			kind: "score",
			score: 1.3,
			levelCount: 3,
			legend: documentedResponse.answers.bug_severity.legend,
			probabilities: { "0": 0, "1": 0.7, "2": 0.3 },
			confidence: 0.54,
			confidenceKind: "distribution",
		});
		expect(result.results.is_urgent.answer).toEqual({ kind: "noul", noul: 0.92, confidenceKind: "none" });
		expect(result.usage).toMatchObject({ inputTokens: 332, outputTokens: 34 });
		expect(result.provenance).toMatchObject({ backend: "typesafe", modelVersion: "jev-1.13.0", attempts: 1 });
	});

	it("sends OpenCode Zen Jev decisions through the native System One route", async () => {
		let observed: { path: string; authorization: string | null; model: string } | undefined;
		using fixture = await roleFixture(
			async req => {
				const body = (await req.json()) as { model: string };
				observed = {
					path: new URL(req.url).pathname,
					authorization: req.headers.get("authorization"),
					model: body.model,
				};
				return Response.json({ ...documentedResponse, model: "jev-1.13" });
			},
			{ provider: "opencode-zen", id: "jev-1.13" },
		);
		const result = await fixture.evaluate();

		expect(fixture.model).toMatchObject({
			provider: "opencode-zen",
			id: "jev-1.13",
			api: "typesafe",
			kind: "judge",
		});
		expect(observed).toEqual({
			path: "/v1/systemone",
			authorization: "Bearer local-test-key",
			model: "jev-1.13",
		});
		expect(result.provenance).toMatchObject({ backend: "typesafe", modelVersion: "jev-1.13", attempts: 1 });
	});

	it("uses a non-Jev role's wire identity and its reported cost", async () => {
		let requested = "";
		using fixture = await roleFixture(
			async req => {
				requested = ((await req.json()) as { model: string }).model;
				return Response.json({
					...documentedResponse,
					model: requested,
					usage: { input_tokens: 332, output_tokens: 34, cost: 0.002 },
				});
			},
			{ id: "claude-sonnet-4-6" },
		);
		const result = await fixture.evaluate();
		expect(requested).toBe("claude-sonnet-4-6");
		expect(result.results.department.answer?.kind).toBe("choice");
		expect(result.provenance.modelVersion).toBe(requested);
		expect(result.usage?.estCostUsd).toBe(0.002);
		expect(fixture.backend.status().spendThisSessionUsd).toBe(0.002);
	});

	it("falls back in native role order with each candidate's route and credentials", async () => {
		const seen: Array<{ path: string; key: string | null; tenant: string | null; model: string }> = [];
		const record = async (req: Request) => {
			const body = (await req.json()) as { model: string };
			seen.push({
				path: new URL(req.url).pathname,
				key: req.headers.get("authorization"),
				tenant: req.headers.get("x-tenant"),
				model: body.model,
			});
			return body.model;
		};
		using primary = await roleFixture(
			async req => {
				await record(req);
				return new Response(null, { status: 422 });
			},
			{
				id: "primary-v1",
				requestModelId: "team-gateway/bifrost/native/primary",
				expectedResponseModelId: "primary-producer",
				headers: { "x-tenant": "primary" },
			},
			"primary-key",
		);
		using backup = await roleFixture(
			async req => {
				await record(req);
				return Response.json({ ...documentedResponse, model: "backup-producer" });
			},
			{
				provider: "backup-fixture",
				id: "backup-v2",
				requestModelId: "team-gateway/bifrost/native/backup",
				expectedResponseModelId: "backup-producer",
				api: "openrouter-decisions",
				headers: { "x-tenant": "backup" },
			},
			"backup-key",
		);
		primary.authStorage.keys.setRuntime(backup.model.provider, "backup-key");
		primary.modelRegistry.registerProvider(backup.model.provider, {
			baseUrl: backup.model.baseUrl,
			api: backup.model.api,
			apiKey: "backup-key",
			models: [backup.model],
		});
		cfgRetryFallbackChains.set(primary.settings, { judge: [`${backup.model.provider}/${backup.model.id}`] });
		primary.backend.prepare?.(context({ modelRegistry: primary.modelRegistry }));
		const routeIdentity = primary.backend.modelVersion;
		const result = await primary.evaluate();
		expect(seen).toEqual([
			{
				path: "/v1/systemone",
				key: "Bearer primary-key",
				tenant: "primary",
				model: "team-gateway/bifrost/native/primary",
			},
			{
				path: "/decisions",
				key: "Bearer backup-key",
				tenant: "backup",
				model: "team-gateway/bifrost/native/backup",
			},
		]);
		expect(result.results.department.answer?.kind).toBe("choice");
		expect(result.provenance).toMatchObject({
			backend: "typesafe",
			modelVersion: "backup-producer",
			api: "openrouter-decisions",
			provider: "backup-fixture",
			requestedModel: "team-gateway/bifrost/native/backup",
			attempts: 2,
		});
		expect(primary.backend.modelVersion).toBe(routeIdentity);
	});

	for (const [status, kind] of [
		[401, "auth"],
		[402, "quota"],
		[403, "auth"],
		[422, "validation"],
	] as const) {
		it(`surfaces terminal ${status} without retrying the same credential`, async () => {
			let calls = 0;
			using fixture = await roleFixture(() => {
				calls++;
				return new Response(null, { status });
			});
			const result = await fixture.evaluate(request(), { retries: 2 });
			expect(calls).toBe(1);
			expect(result.error).toMatchObject({ kind, httpStatus: status, retryable: false });
			expect(classifyBreakerSignal(result.error)).toBe(status === 422 ? "failure" : "terminal-open");
			expect(result.provenance.attempts).toBe(1);
		});
	}

	it("retries overload within the shared attempt budget", async () => {
		let calls = 0;
		using fixture = await roleFixture(() =>
			++calls === 1 ? new Response(null, { status: 529, headers: { "Retry-After": "0" } }) : success(),
		);
		const result = await fixture.evaluate(request(), { retries: 1 });
		expect(result.results.department.answer?.kind).toBe("choice");
		expect(result.provenance.attempts).toBe(2);
		expect(calls).toBe(2);
	});

	it("reports the last overload when the attempt budget is exhausted", async () => {
		using fixture = await roleFixture(() => new Response(null, { status: 529, headers: { "Retry-After": "0" } }));
		const result = await fixture.evaluate(request(), { retries: 2 });
		expect(result.provenance.attempts).toBe(3);
		expect(result.error).toMatchObject({ kind: "overload", httpStatus: 529, retryable: true });
	});

	it("does not retry beyond the deadline during Retry-After", async () => {
		let calls = 0;
		using fixture = await roleFixture(() => {
			calls++;
			return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
		});
		const result = await fixture.evaluate(request(), {
			retries: 2,
			signal: AbortSignal.timeout(100),
			deadlineAtMs: Date.now() + 100,
		});
		expect(calls).toBe(1);
		expect(result.timing.timedOut).toBe(true);
		expect(result.results.department.abstainReason).toBe("deadline-exceeded");
	});

	it("cancels a stalled request without treating it as provider failure", async () => {
		const controller = new AbortController();
		using fixture = await roleFixture(() => {
			controller.abort();
			return new Promise<Response>(() => {});
		});
		const result = await fixture.evaluate(request(), { signal: controller.signal });
		expect(result.error?.kind).toBe("cancelled");
		expect(result.timing.timedOut).toBe(false);
	});

	it("rejects malformed JSON", async () => {
		using fixture = await roleFixture(() => new Response("{invalid"));
		const result = await fixture.evaluate();
		expect(result.results.department.abstainReason).toBe("validation-failed");
		expect(result.error?.code).toBe("invalid-json");
	});

	it("does not allow an unknown wire label to become a candidate id", async () => {
		const value = structuredClone(documentedResponse);
		value.answers.department.choice = "unknown-team";
		using fixture = await roleFixture(() => Response.json(value));
		const result = await fixture.evaluate();
		expect(result.results.department.answer).toBeUndefined();
		expect(result.results.department.abstainReason).toBe("validation-failed");
	});

	it("refuses too many options before dispatch", async () => {
		let calls = 0;
		using fixture = await roleFixture(() => {
			calls++;
			return success();
		});
		const input = request();
		const question = input.questions[1];
		if (question.kind !== "choice") throw new Error("bad fixture");
		question.candidates = Array.from({ length: 256 }, (_, i) => ({
			id: `id-${i}`,
			label: `option_${i}`,
			text: `Option ${i}`,
		}));
		const result = await fixture.evaluate(input);
		expect(calls).toBe(0);
		expect(result.results.department.abstainReason).toBe("too-many-options");
		expect(result.provenance.attempts).toBe(0);
	});

	it("tracks cumulative spend independently per feature", async () => {
		using fixture = await roleFixture(success);
		const first = await fixture.evaluate();
		const input = request();
		input.feature = "skills";
		await fixture.evaluate(input, { feature: "skills" });
		await fixture.evaluate();
		const unit = first.usage!.estCostUsd!;
		expect(fixture.backend.status().spendByFeatureUsd).toEqual({ manual: unit * 2, skills: unit });
		expect(fixture.backend.status().spendThisSessionUsd).toBeCloseTo(unit * 3, 12);
	});
});
