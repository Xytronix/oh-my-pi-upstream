import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import * as compatAuth from "@oh-my-pi/pi-catalog/compat/auth";
import { runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { getAgentDbPath, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { captureStdout, saveEnv, startTestBroker, type TestBroker } from "./helpers/t-coding-agen-41";

const TEAM_ORG = "org-team-1111";
const TOKEN = "broker-migrate-bearer";

type OAuthRow = Record<string, unknown> & { refresh: string };

const oauth = (row: OAuthRow, ttlMs = 3_600_000) => ({
	type: "oauth" as const,
	access: `access-${row.refresh}`,
	expires: Date.now() + ttlMs,
	...row,
});

const migrate = () =>
	captureStdout(() => runAuthBrokerCommand({ action: "migrate", flags: { fromLocal: true, includeOauth: true } }));

async function seedLocal(provider: string, ...rows: OAuthRow[]): Promise<void> {
	const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
	try {
		for (const row of rows) await store.upsertAuthCredential(provider, oauth(row));
	} finally {
		store.close();
	}
}

describe("auth-broker migrate", () => {
	let agentDir = "";
	let brokerDir = "";
	let restoreEnv: () => void;
	let broker: TestBroker;

	/** Stores `row` on the broker as its newer copy, then makes the broker serve it. */
	async function seedBroker(provider: string, row: OAuthRow): Promise<void> {
		await broker.store.upsertAuthCredential(provider, oauth(row, 7_200_000));
		await broker.storage.credentials.reload();
	}

	beforeEach(async () => {
		restoreEnv = saveEnv(["OMP_AUTH_BROKER_URL", "OMP_AUTH_BROKER_TOKEN"]);
		agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-migrate-client-"));
		brokerDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-migrate-broker-"));
		setAgentDir(agentDir);
		broker = await startTestBroker(path.join(brokerDir, "agent.db"), TOKEN);
		process.env.OMP_AUTH_BROKER_URL = broker.url;
		process.env.OMP_AUTH_BROKER_TOKEN = TOKEN;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await broker[Symbol.asyncDispose]();
		await removeWithRetries(agentDir);
		await removeWithRetries(brokerDir);
		restoreEnv();
	});

	test("rerun skips an already-migrated org-only row instead of re-uploading a stale refresh token", async () => {
		// Login recovered neither email nor account: the org id is the only identity the snapshot can echo back.
		await seedLocal("anthropic", { refresh: "refresh-local-stale", orgId: TEAM_ORG, orgName: "Team" });
		expect(await migrate()).toContain("uploaded");
		expect(broker.store.getOAuth("anthropic")).toMatchObject({ refresh: "refresh-local-stale", orgId: TEAM_ORG });

		// The broker rotates the token after migration; a rerun must not clobber it with the local copy.
		await seedBroker("anthropic", { refresh: "refresh-rotated", orgId: TEAM_ORG, orgName: "Team" });
		const secondRun = await migrate();
		expect(secondRun).toContain("already on broker");
		expect(secondRun).toContain("Nothing to migrate");
		expect(broker.store.getOAuth("anthropic")?.refresh).toBe("refresh-rotated");
		expect(broker.store.listAuthCredentials("anthropic")).toHaveLength(1);
	});

	test.each([
		{
			provider: "google-antigravity",
			shared: "project",
			identity: { projectId: "aicode-consumers" },
			local: ["alice@example.test", "bob@example.test"],
		},
		{
			provider: "openai-codex",
			shared: "workspace",
			identity: { accountId: "ws-team-2222", orgId: "ws-team-2222" },
			local: ["alice@example.com"],
		},
	])(
		"uploads $provider accounts that only share a $shared id with an account on the broker",
		async ({ provider, identity, local }) => {
			await seedBroker(provider, { email: "carol@example.com", refresh: "refresh-broker-carol", ...identity });
			await seedLocal(provider, ...local.map(email => ({ email, refresh: `refresh-local-${email}`, ...identity })));
			await migrate();
			expect(broker.store.listAuthCredentials(provider).map(row => row.credential)).toMatchObject([
				{ email: "carol@example.com", refresh: "refresh-broker-carol" },
				...local.map(email => ({ email, refresh: `refresh-local-${email}` })),
			]);
		},
	);

	test.each([
		{
			// Stored before its email was recovered, so keyed by account: uploading would claim it and overwrite the token.
			held: "an email-less row keyed by account",
			provider: "anthropic",
			onBroker: { accountId: "acct-3333", orgId: TEAM_ORG, orgName: "Team" },
			local: { email: "alice@example.com", accountId: "acct-3333", orgId: TEAM_ORG, orgName: "Team" },
		},
		{
			// Only the local row carries an account id, so uploading would add a second row for the same account.
			held: "a row keyed by email while the local one is keyed by account",
			provider: "google-antigravity",
			onBroker: { email: "alice@example.test", projectId: "aicode-consumers" },
			local: { email: "alice@example.test", accountId: "acct-4444", projectId: "aicode-consumers" },
		},
	])("keeps the broker's newer token for an account it holds as $held", async ({ provider, onBroker, local }) => {
		// Antigravity is paused in its auth rules; its credential rows still migrate.
		vi.spyOn(compatAuth, "providerDisabledReason").mockReturnValue(undefined);
		await seedBroker(provider, { ...onBroker, refresh: "refresh-broker-newer" });
		await seedLocal(provider, { ...local, refresh: "refresh-local-stale" });
		expect(await migrate()).toContain("already on broker");
		expect(broker.store.listAuthCredentials(provider)).toHaveLength(1);
		expect(broker.store.getOAuth(provider)?.refresh).toBe("refresh-broker-newer");
	});
});
