/** Explicit diagnostics and credential migration; never runs during startup or an ordinary user turn. */
import type { Model } from "@oh-my-pi/pi-ai";
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { judgmentHelp } from "../cli/command-help";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { resolveJudgmentEnabled, resolvePrivacyMode } from "../decision/resolve";
import { judgeRoleModels, resolveJudge } from "../judgment";
import { createJudgmentPolicyScope, resolveTypeSafeCredential, sharedJudgmentStatus } from "../judgment/config";
import { migrateTypeSafeAuth } from "../judgment/migrate-auth";
import probeInstructions from "../prompts/system/judgment-probe.md" with { type: "text" };
import { discoverAuthStorage } from "../session/auth-broker-config";

export default class Judgment extends Command {
	static description = judgmentHelp.description;
	static args = {
		action: Args.string({
			description: "Maintenance action",
			required: false,
			options: ["status", "migrate-auth", "probe"],
		}),
	};
	static flags = {
		json: Flags.boolean({ description: "Print non-secret status as JSON" }),
		"dry-run": Flags.boolean({ description: "Preview migrate-auth without validation or changes" }),
	};
	async run(): Promise<void> {
		const { args, flags } = await this.parse(Judgment);
		const action = args.action ?? "status";
		if (flags["dry-run"] && action !== "migrate-auth") throw new Error("--dry-run applies only to migrate-auth");
		const settings =
			action === "migrate-auth" && !flags["dry-run"] ? await Settings.init() : await Settings.loadReadOnly();
		const authStorage = await discoverAuthStorage();
		const authContext = { authStorage };
		try {
			if (action === "migrate-auth") {
				const result = await migrateTypeSafeAuth(settings, authStorage, { dryRun: flags["dry-run"] });
				console.log(
					flags.json
						? JSON.stringify(result)
						: result.migrated
							? "TypeSafe login stored; legacy config credential retired. Both judgment paths now use /login typesafe."
							: result.dryRun
								? "Migration preview only; no credentials or configuration changed."
								: "No legacy config credential to migrate. Manage credentials with /login typesafe.",
				);
				return;
			}
			const registry = new ModelRegistry(authStorage);
			await registry.refresh();
			if (action === "status") {
				const chain = judgeRoleModels(settings, registry);
				const report = {
					enabled: resolveJudgmentEnabled(settings),
					privacy: resolvePrivacyMode(settings),
					chain: chain.map(model => ({
						model: `${model.provider}/${model.id}`,
						api: model.api,
						baseUrl: model.baseUrl,
					})),
					typesafeCredentialSource: resolveTypeSafeCredential(settings, authContext).source,
					summary: sharedJudgmentStatus(settings, chain),
				};
				console.log(flags.json ? JSON.stringify(report) : report.summary);
				return;
			}
			if (!resolveJudgmentEnabled(settings) || resolvePrivacyMode(settings) !== "full-context")
				throw new Error("Judgment probe blocked by shared enable/privacy settings");
			const scope = createJudgmentPolicyScope(settings, AbortSignal.timeout(8000));
			try {
				const start = performance.now();
				const judge = resolveJudge({ settings, registry, purpose: "judgment-probe" });
				let answered: Model | undefined;
				const result = await judge.withSystemOneCandidate(
					(candidate, _kind, model) => {
						answered = model;
						return candidate.judge(
							{
								state: { left: 2, right: 1 },
								questions: { greater: { type: "noul", instructions: probeInstructions } },
							},
							{ signal: scope.signal },
						);
					},
					{ signal: scope.signal },
				);
				if (!Number.isFinite(result.answers.greater.noul) || result.answers.greater.noul <= 0.5)
					throw new Error("Judgment probe failed its answer check");
				console.log(
					JSON.stringify({
						ok: true,
						candidate: answered && `${answered.provider}/${answered.id}`,
						model: result.model,
						requestedModel: result.requestedModel,
						confidenceKind: result.confidenceKind,
						latencyMs: Math.round(performance.now() - start),
						inputTokens: result.usage.input,
						outputTokens: result.usage.output,
						answer: result.answers.greater.noul,
					}),
				);
			} finally {
				scope.dispose();
			}
		} finally {
			authStorage.close();
		}
	}
}
