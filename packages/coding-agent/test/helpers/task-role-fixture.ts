import { afterEach } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";
import { cfgModelRoles } from "../../src/config/model-settings";
import { cfgDecisionSubagentRoutingMode } from "../../src/decision/settings";
import { TaskTool } from "../../src/task";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { ModelRegistry } from "../../src/config/model-registry";
import type { ToolSession } from "../../src/tools";
import {
	cfgTaskRoutingConservativeProfile,
	cfgTaskRoutingProfiles,
} from "@oh-my-pi/pi-coding-agent/config/fork-settings";

const configured = new WeakSet<ToolSession>();
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

export function configureTaskRoleFixture(session: ToolSession, fixtureModels?: readonly Model[]): ToolSession {
	if (configured.has(session)) return session;
	configured.add(session);
	if (!session.modelRegistry) {
		const models = fixtureModels?.length
			? fixtureModels
			: [
					buildModel({
						provider: "test",
						id: "task-model",
						name: "Task fixture",
						api: "openai-completions",
						baseUrl: "https://example.invalid",
						reasoning: true,
						input: ["text", "image"],
						supportsTools: true,
						contextWindow: 128000,
						maxTokens: 4096,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					}),
				];
		const directory = TempDir.createSync("@omp-task-role-fixture-");
		const authStorage = createInMemoryAuthStorage();
		const registry = new ModelRegistry(authStorage, directory.join("models.yml"), {
			settings: session.settings,
			fetch: async () => {
				throw new Error("Task policy fixtures must not contact a provider");
			},
		});
		for (const provider of new Set(models.map(candidate => candidate.provider))) {
			const candidates = models.filter(candidate => candidate.provider === provider);
			registry.registerProvider(provider, {
				api: candidates[0]!.api,
				baseUrl: candidates[0]!.baseUrl,
				apiKey: "fixture-key",
				models: candidates.map(candidate => {
					if (candidate.contextWindow === null || candidate.maxTokens === null)
						throw new Error("Task policy fixtures require published worker limits");
					return {
						...toModelSpec(candidate),
						contextWindow: candidate.contextWindow,
						maxTokens: candidate.maxTokens,
					};
				}),
			});
		}
		session.modelRegistry = registry;
		session.authStorage = authStorage;
		cleanups.push(() => {
			authStorage.close();
			directory.removeSync();
		});
	}
	const modelEntry = session.modelRegistry.getAvailable()[0];
	if (!modelEntry) throw new Error("Task policy fixture has no authenticated model");
	const selector = `${modelEntry.provider}/${modelEntry.id}`;
	cfgModelRoles.override(session.settings, { ...cfgModelRoles.get(session.settings), fixtureTask: selector });
	cfgTaskRoutingProfiles.override(session.settings, { investigation: "@fixtureTask" });
	cfgTaskRoutingConservativeProfile.override(session.settings, "investigation");
	cfgDecisionSubagentRoutingMode.override(session.settings, "off");
	return session;
}

export function createTaskToolForFixture(session: ToolSession) {
	return TaskTool.create(configureTaskRoleFixture(session));
}
