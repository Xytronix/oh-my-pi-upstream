import { describe, expect, it, spyOn } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	computeNonMessageBreakdown,
	computeNonMessageTokens,
	estimateToolSchemaTokens,
	invalidateToolSchemaMetadata,
	type NonMessageTokenSource,
	toolSchemaFragments,
} from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { applyToolProxy } from "../../src/extensibility/tool-proxy";

const tokenizer = new Tokenizer();

/** External arktype copies expose bind on callable schemas, unlike omptype. */
function bindCapableSchema() {
	return Object.assign((value: unknown) => value, {
		toJsonSchema: () => ({ type: "object", properties: { a: { type: "string" } } }),
		assert: (value: unknown) => value,
	});
}

describe("extension tool context accounting", () => {
	it("counts a proxied bind-capable callable schema by its wire JSON Schema", () => {
		// Binding the schema loses its wire surface and once poisoned token accounting.
		const schema = bindCapableSchema();
		const unwrapped = { name: "ext", description: "ext tool", parameters: schema };
		const wrapper: Record<string, unknown> = {};
		applyToolProxy(unwrapped, wrapper);
		const proxied = wrapper as { name: string; description: string; parameters: unknown };
		expect(estimateToolSchemaTokens([proxied as never], tokenizer)).toBe(
			estimateToolSchemaTokens([unwrapped as never], tokenizer),
		);
		const breakdown = computeNonMessageBreakdown(
			{ systemPrompt: ["base"], agent: { state: { tools: [proxied] } } } as never,
			tokenizer,
		);
		expect(breakdown.toolsTokens).toBe(estimateToolSchemaTokens([unwrapped as never], tokenizer));
		expect(breakdown.toolsTokens).toBeGreaterThan(0);
	});

	it("reuses identical wire bytes across rosters and revisions but re-reads live metadata", () => {
		const counter = new Tokenizer();
		const count = spyOn(counter, "countTokens");
		let description = "first";
		let parameters = { type: "string" };
		const examples = [{ call: { value: "one" } }];
		const tool = {
			name: "ext",
			get description() {
				return description;
			},
			get parameters() {
				return parameters;
			},
			examples,
		};
		const roster = [tool];
		const estimate = (revision: number, tools = roster, pruneDescriptions = false) =>
			estimateToolSchemaTokens(tools, counter, { sourceRevision: revision, pruneDescriptions });

		const original = estimate(0);
		expect(estimate(1)).toBe(original);
		expect(estimate(1, [...roster])).toBe(original);
		expect(count).toHaveBeenCalledTimes(1);

		description = "a longer live description";
		expect(estimate(2)).toBe(tokenizer.countTokens(toolSchemaFragments(tool).fragments));
		examples[0]!.call.value = "a longer example inside the same array";
		invalidateToolSchemaMetadata(roster);
		expect(estimate(2)).toBe(tokenizer.countTokens(toolSchemaFragments(tool).fragments));
		parameters = { type: "number" };
		expect(estimate(3)).toBe(tokenizer.countTokens(toolSchemaFragments(tool).fragments));
		expect(estimate(3, roster, true)).toBe(
			tokenizer.countTokens(toolSchemaFragments(tool, { pruneDescriptions: true }).fragments),
		);
		expect(count).toHaveBeenCalledTimes(5);
	});
});

describe("tool schema serialization failures", () => {
	it("reports cyclic schema serialization without charging unavailable schema text", () => {
		const parameters: Record<string, unknown> = { type: "object" };
		parameters.properties = { self: parameters };
		const tool = { name: "cyclic", description: "cyclic tool", parameters } as never;
		const result = toolSchemaFragments(tool, { displayIndent: 2 });
		expect(result.schemaError).toBeDefined();
		expect(result.fragments).toEqual(["cyclic", "cyclic tool"]);
		expect(result.display).toEqual(result.fragments);
		expect(estimateToolSchemaTokens([tool], tokenizer)).toBe(tokenizer.countTokens(result.fragments));
	});
});

describe("effective tool accounting", () => {
	it("uses effective tools with pruning and tracks raw plus effective metadata revisions", () => {
		const raw = [{ name: "hidden", description: "Not sent. ".repeat(100), parameters: {} }] as never[];
		let name = "allowed";
		const effective = [
			{
				get name() {
					return name;
				},
				description: "Visible tool instructions. ".repeat(30),
				parameters: { type: "object", properties: { value: { type: "string", description: "A value." } } },
			},
		] as never[];
		let prune = true;
		const revisions: [number, number][] = [];
		const session: NonMessageTokenSource = {
			systemPrompt: ["base"],
			agent: {
				state: { tools: raw },
				getContextTools: (sourceRevision = 0, metadataRevision = 0) => {
					revisions.push([sourceRevision, metadataRevision]);
					return effective;
				},
				prunesToolDescriptions: () => prune,
			},
		};
		const pruned = computeNonMessageBreakdown(session, tokenizer, 7).toolsTokens;
		expect(pruned).toBe(
			estimateToolSchemaTokens(effective, tokenizer, { sourceRevision: 7, pruneDescriptions: true }),
		);
		expect(computeNonMessageTokens(session, tokenizer, 7)).toBe(tokenizer.countTokens(["base"]) + pruned);
		invalidateToolSchemaMetadata(raw);
		computeNonMessageTokens(session, tokenizer, 7);
		expect(revisions.at(-1)).toEqual([7, 1]);

		name = "expanded_tool_name_".repeat(20);
		invalidateToolSchemaMetadata(effective);
		const expanded = computeNonMessageBreakdown(session, tokenizer, 7).toolsTokens;
		expect(expanded).toBeGreaterThan(pruned);
		prune = false;
		const full = computeNonMessageBreakdown(session, tokenizer, 7).toolsTokens;
		expect(full).toBe(estimateToolSchemaTokens(effective, tokenizer, { sourceRevision: 7 }));
		expect(full).toBeGreaterThan(expanded);
	});
});
