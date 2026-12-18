import { expect, it } from "bun:test";
import { context, documentedResponse, roleFixture } from "./backend-fixtures";

it("is unavailable without a role credential and never dispatches", async () => {
	let calls = 0;
	using fixture = await roleFixture(
		() => {
			calls++;
			return Response.json(documentedResponse);
		},
		{},
		null,
	);
	fixture.backend.prepare?.(context({ modelRegistry: fixture.modelRegistry }));
	expect(fixture.backend.status()).toMatchObject({ configured: false, availability: "unavailable" });
	const result = await fixture.evaluate();
	expect(calls).toBe(0);
	expect(result.provenance.attempts).toBe(0);
	expect(result.results.department.abstainReason).toBe("no-credential");
});

it("observes new and rotated judge-role credentials at call time", async () => {
	const seen: Array<string | null> = [];
	using fixture = await roleFixture(
		req => {
			seen.push(req.headers.get("authorization"));
			return Response.json(documentedResponse);
		},
		{},
		null,
	);
	await fixture.evaluate();
	fixture.authStorage.keys.setRuntime(fixture.model.provider, "first-key");
	fixture.modelRegistry.registerProvider(fixture.model.provider, {
		baseUrl: fixture.model.baseUrl,
		api: fixture.model.api,
		apiKey: "first-key",
		models: [fixture.model],
	});
	const first = await fixture.evaluate();
	fixture.authStorage.keys.setRuntime(fixture.model.provider, "second-key");
	const second = await fixture.evaluate();
	expect(first.results.department.answer?.kind).toBe("choice");
	expect(second.results.department.answer?.kind).toBe("choice");
	expect(seen).toEqual(["Bearer first-key", "Bearer second-key"]);
	expect(fixture.backend.status().availability).toBe("available");
});
