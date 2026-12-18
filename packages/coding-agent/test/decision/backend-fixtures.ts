import { AuthStorage, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { createTypesafeBackend } from "../../src/decision/typesafe-backend";
import type { DecisionCallContext, DecisionRequest } from "../../src/decision/types";

// TypeSafeDocs.md §4.2, kept literal so wire tests cannot echo the serializer.
export const documentedRequest = {
	state: "The export button crashes the settings page in Safari. It works in Chrome, but a few of our customers only use Safari.",
	model: "jev-latest",
	questions: {
		is_urgent: {
			type: "noul",
			instructions: "Does this convey urgency?",
			criteria: { true: "Explicitly time-sensitive", false: "No urgency expressed" },
		},
		department: {
			type: "choice",
			instructions: "Which team should handle this?",
			criteria: {
				billing: "Payments, invoicing, refunds",
				technical: "Bugs, outages, integrations",
				sales: "Pricing, upgrades, new accounts",
			},
		},
		bug_severity: {
			type: "score",
			instructions: "How severe is the reported issue?",
			criteria: [
				"Cosmetic; no impact to functionality",
				"Broken or degraded feature, but workaround exists",
				"Blocking issue; no workaround exists",
			],
		},
	},
};

export const documentedResponse = {
	// The service resolves a requested alias to a concrete version in its response.
	model: "jev-1.13.0",
	answers: {
		is_urgent: { type: "noul", noul: 0.92 },
		department: {
			type: "choice",
			choice: "technical",
			probabilities: { billing: 0.08, technical: 0.85, sales: 0.07 },
			confidence: 0.82,
		},
		bug_severity: {
			type: "score",
			score: 1.3,
			legend: {
				"0": "Cosmetic; no impact to functionality",
				"1": "Broken or degraded feature, but workaround exists",
				"2": "Blocking issue; no workaround exists",
			},
			probabilities: { "0": 0.0, "1": 0.7, "2": 0.3 },
			confidence: 0.54,
		},
	},
	usage: { input_tokens: 332, output_tokens: 34 },
};

export function request(): DecisionRequest {
	return {
		contractVersion: 1,
		feature: "manual",
		policyVersion: 1,
		state: {
			payload: documentedRequest.state,
			bytes: new TextEncoder().encode(JSON.stringify(documentedRequest.state)).length,
			snapshotId: "snapshot",
			workspaceId: "workspace",
			permissionScopeId: "permissions",
			redactedFields: [],
		},
		questions: [
			{
				id: "is_urgent",
				version: 1,
				cacheable: true,
				kind: "noul",
				instructions: documentedRequest.questions.is_urgent.instructions,
				criteria: documentedRequest.questions.is_urgent.criteria,
			},
			{
				id: "department",
				version: 1,
				cacheable: true,
				kind: "choice",
				instructions: documentedRequest.questions.department.instructions,
				candidates: Object.entries(documentedRequest.questions.department.criteria).map(([label, text]) => ({
					id: `internal-${label}`,
					label,
					text,
				})),
			},
			{
				id: "bug_severity",
				version: 1,
				cacheable: true,
				kind: "score",
				instructions: documentedRequest.questions.bug_severity.instructions,
				levels: documentedRequest.questions.bug_severity.criteria,
			},
		],
	};
}

export function context(overrides: Partial<DecisionCallContext> = {}): DecisionCallContext {
	return {
		signal: AbortSignal.timeout(2_000),
		deadlineAtMs: Date.now() + 2_000,
		retries: 0,
		generation: 0,
		sequence: 0,
		sessionId: "backend-test",
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		decisionDepth: 0,
		feature: "manual",
		config: {
			feature: "manual",
			mode: "suggest",
			backendId: "typesafe",
			model: "",
			deadlineMs: 2_000,
			retries: 0,
			maxStateBytes: 60_000,
			concurrency: 1,
			spendCapUsd: 1,
			fallback: "existing",
			log: "off",
		},
		...overrides,
	};
}

export interface RoleFixtureContext {
	settings: Settings;
	modelRegistry: ModelRegistry;
}

export async function roleFixture(
	handler: (req: Request) => Response | Promise<Response>,
	overrides: Partial<Model> = {},
	key: string | null = "local-test-key",
) {
	const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
	const authStorage = await AuthStorage.create(":memory:");
	const model = {
		...getBundledModel("typesafe", "jev-latest")!,
		provider: "role-fixture",
		...overrides,
		baseUrl: server.url.toString(),
		contextWindow: overrides.contextWindow ?? 128_000,
		maxTokens: overrides.maxTokens ?? 4_096,
	} as Model & { contextWindow: number; maxTokens: number };
	if (key !== null) authStorage.keys.setRuntime(model.provider, key);
	const modelRegistry = new ModelRegistry(authStorage, "/nonexistent/role-fixture-models.yml");
	if (key !== null)
		modelRegistry.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			apiKey: key,
			models: [model],
		});
	const settings = Settings.isolated({ modelRoles: { judge: `${model.provider}/${model.id}` } });
	const backend = createTypesafeBackend(settings);
	return {
		settings,
		modelRegistry,
		authStorage,
		model,
		backend,
		evaluate: (input = request(), options: Partial<DecisionCallContext> = {}) =>
			backend.evaluate(input, context({ ...options, modelRegistry })),
		[Symbol.dispose]() {
			modelRegistry.unregisterProvider(model.provider);
			authStorage.close();
			server.stop(true);
		},
	};
}
