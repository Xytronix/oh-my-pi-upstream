import { afterEach, beforeEach, describe, expect, it, test, vi } from "bun:test";
import * as path from "node:path";
import { OAuthAccounts } from "@oh-my-pi/pi-ai/auth/oauth";
import { BROKER_CALLBACK_PORT_ENV } from "@oh-my-pi/pi-ai/registry/engine/oauth-code";
import { remoteLoginSshArgs, runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { captureStdout } from "./helpers/t-coding-agen-41";
import { restoreEnvValue } from "./helpers/settings-test-state";

describe("auth-broker direct login", () => {
	let agentDir: TempDir | undefined;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

	beforeEach(() => {
		agentDir = TempDir.createSync("@omp-auth-broker-login-");
		setAgentDir(agentDir.path());
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (originalAgentDir) setAgentDir(originalAgentDir);
		else {
			setAgentDir(fallbackAgentDir);
			delete process.env.PI_CODING_AGENT_DIR;
		}
		if (agentDir) {
			try {
				await agentDir.remove();
			} catch {}
			agentDir = undefined;
		}
	});

	test("force-refreshes the credential target before completing an alias login", async () => {
		const order: string[] = [];
		vi.spyOn(OAuthAccounts.prototype, "login").mockImplementation(async provider => {
			order.push(`login:${provider}`);
			return undefined;
		});
		const refreshStarted = Promise.withResolvers<void>();
		const releaseRefresh = Promise.withResolvers<void>();
		const refreshProvider = vi
			.spyOn(ModelRegistry.prototype, "refreshProvider")
			.mockImplementation(async (provider, strategy) => {
				order.push(`refresh:${provider}:${strategy}`);
				refreshStarted.resolve();
				await releaseRefresh.promise;
			});
		const refreshAll = vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue();
		vi.spyOn(process.stdout, "write").mockImplementation((() => true) as typeof process.stdout.write);

		let settled = false;
		const command = runAuthBrokerCommand({
			action: "login",
			flags: { provider: "openai-codex-device" },
		}).finally(() => {
			settled = true;
		});

		try {
			await Promise.race([refreshStarted.promise, command]);
			expect(refreshProvider).toHaveBeenCalledWith("openai-codex", "online");
			expect(refreshAll).not.toHaveBeenCalled();
			expect(order).toEqual(["login:openai-codex-device", "refresh:openai-codex:online"]);
			expect(settled).toBe(false);
		} finally {
			releaseRefresh.resolve();
			await command;
		}
	});
});

const env = "PI_ANTHROPIC_OAUTH_CALLBACK_PORT";
const original = process.env[env];

describe("auth-broker remote login", () => {
	afterEach(() => restoreEnvValue(env, original));

	it.each([undefined, "54600"])("pins remote Anthropic login to the SSH forward (local override: %s)", override => {
		restoreEnvValue(env, override);
		const port = override ?? "54545";
		expect(remoteLoginSshArgs("anthropic", "user@broker")).toEqual([
			"-L",
			`${port}:127.0.0.1:${port}`,
			"-o",
			"ExitOnForwardFailure=yes",
			"user@broker",
			`env ${BROKER_CALLBACK_PORT_ENV}=${port} omp auth-broker login anthropic`,
		]);
	});

	it("pins a fixed-port remote login to its SSH forward", () => {
		expect(remoteLoginSshArgs("openai-codex", "user@broker")).toEqual([
			"-L",
			"1455:127.0.0.1:1455",
			"-o",
			"ExitOnForwardFailure=yes",
			"user@broker",
			`env ${BROKER_CALLBACK_PORT_ENV}=1455 omp auth-broker login openai-codex`,
		]);
	});

	it("passes --no-extensions on to the remote login", async () => {
		const flags = { provider: "openai-codex", via: "user@broker", dryRun: true, noExtensions: true };
		const printed = await captureStdout(() => runAuthBrokerCommand({ action: "login", flags }));
		expect(printed).toContain("omp auth-broker login openai-codex --no-extensions");
	});

	it("rejects a local extension file for a remote login", async () => {
		const flags = { provider: "openai-codex", via: "user@broker", dryRun: true, extensions: ["./local.ts"] };
		await expect(runAuthBrokerCommand({ action: "login", flags })).rejects.toThrow("cannot be combined with --via");
	});

	it("requires a concrete port for an SSH forward", () => {
		process.env[env] = "0";
		expect(() => remoteLoginSshArgs("anthropic", "user@broker")).toThrow("choose a fixed port");
	});
});
