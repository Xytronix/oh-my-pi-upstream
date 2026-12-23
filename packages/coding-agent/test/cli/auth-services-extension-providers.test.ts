import { afterEach, expect, test } from "bun:test";
import * as path from "node:path";
import {
	AuthStorage,
	type CredentialHealthResult,
	getOAuthProviders,
	type OAuthCredential,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, AuthBrokerRefresher, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { getAgentDbPath, getAgentDir, getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import {
	createBrokerAuthStorage,
	loadBrokerExtensionProviders,
	runAuthBrokerCommand,
} from "../../src/cli/auth-broker-cli";
import { runAuthGatewayCommand } from "../../src/cli/auth-gateway-cli";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { captureStdout, saveEnv } from "../helpers/t-coding-agen-41";

const PROVIDER = "acme-login";
const SOURCE_ID = "ext://acme-login";
const CONFIGURED_PROVIDER = "acme-configured";
const BEARER = "broker-ext-token";

afterEach(() => {
	unregisterOAuthProvider(PROVIDER);
	unregisterOAuthProvider(CONFIGURED_PROVIDER);
});

/**
 * An extension provider with one chat model and an OAuth login whose refresh posts the refresh token to `tokenUrl`,
 * refreshed only behind a request when `refreshOnUseOnly` is set.
 */
async function writeProviderExtension(
	dir: TempDir,
	tokenUrl: string,
	provider = PROVIDER,
	refreshOnUseOnly = false,
): Promise<string> {
	const file = dir.join(`${provider}.ts`);
	await Bun.write(
		file,
		`export default function (pi) {
	pi.registerProvider(${JSON.stringify(provider)}, {
		baseUrl: "http://127.0.0.1:9/v1",
		api: "openai-completions",
		models: [{
			id: "acme-chat",
			name: "Acme Chat",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		}],
		oauth: {
			name: "Acme",
			refreshOnUseOnly: ${refreshOnUseOnly},
			login: async () => { throw new Error("no login in tests"); },
			refreshToken: async credentials => {
				const response = await fetch(${JSON.stringify(tokenUrl)}, { method: "POST", body: credentials.refresh });
				const { access, refresh } = await response.json();
				return { ...credentials, access, refresh, expires: Date.now() + 3_600_000 };
			},
		},
	});
}
`,
	);
	return file;
}

test("the broker refreshes the login of an extension provider", async () => {
	using dir = TempDir.createSync("omp-broker-ext-refresh-");
	const refreshTokens: string[] = [];
	using tokenServer = Bun.serve({
		port: 0,
		async fetch(req) {
			refreshTokens.push(await req.text());
			return Response.json({ access: `fresh-access-${refreshTokens.length}`, refresh: "rotated-refresh" });
		},
	});
	const extension = await writeProviderExtension(dir, `http://127.0.0.1:${tokenServer.port}/token`);
	const store = await SqliteAuthCredentialStore.open(dir.join("broker.db"));
	const storage = createBrokerAuthStorage(store);
	await storage.credentials.reload();
	await storage.credentials.set(PROVIDER, {
		type: "oauth",
		access: "stale-access",
		refresh: "first-refresh",
		expires: Date.now() - 60_000,
	} as OAuthCredential);
	const id = storage.credentials.list(PROVIDER)[0].id;
	await loadBrokerExtensionProviders(Settings.isolated(), { extensions: [extension], noExtensions: true }, storage);
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BEARER], disableRefresher: true });
	try {
		await new AuthBrokerClient({ url: handle.url, token: BEARER }).refreshCredential(id);
		expect(refreshTokens).toEqual(["first-refresh"]);
		expect(storage.credentials.get(PROVIDER)).toMatchObject({ access: "fresh-access-1", refresh: "rotated-refresh" });
	} finally {
		await handle.close();
		storage.close();
		store.close();
	}
});

test("the broker refreshes an extension provider's login with the refresh reason", async () => {
	using dir = TempDir.createSync("omp-broker-ext-refresh-");
	const refreshes: Array<{ refresh: string; reason: string | undefined }> = [];
	// The login an extension provider registers in the broker process.
	registerOAuthProvider({
		id: PROVIDER,
		name: "Acme",
		sourceId: SOURCE_ID,
		login: async () => {
			throw new Error("no login in tests");
		},
		refreshToken: async (credentials, _signal, reason) => {
			refreshes.push({ refresh: credentials.refresh, reason });
			return { ...credentials, access: "fresh-access", refresh: "rotated-refresh", expires: Date.now() + 3_600_000 };
		},
	});
	const store = await SqliteAuthCredentialStore.open(dir.join("broker.db"));
	const storage = createBrokerAuthStorage(store);
	await storage.credentials.reload();
	await storage.credentials.set(PROVIDER, {
		type: "oauth",
		access: "stale-access",
		refresh: "first-refresh",
		expires: Date.now() - 60_000,
	});
	const id = storage.credentials.list(PROVIDER)[0].id;
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BEARER], disableRefresher: true });
	try {
		await new AuthBrokerClient({ url: handle.url, token: BEARER }).refreshCredential(id, undefined, "usage-probe");
		expect(refreshes).toEqual([{ refresh: "first-refresh", reason: "usage-probe" }]);
		expect(storage.credentials.get(PROVIDER)).toMatchObject({ access: "fresh-access", refresh: "rotated-refresh" });
	} finally {
		await handle.close();
		storage.close();
		store.close();
	}
});

test("omp auth-broker refresh refreshes the login of an extension provider", async () => {
	using dir = TempDir.createSync("omp-broker-ext-cli-refresh-");
	const refreshTokens: string[] = [];
	using tokenServer = Bun.serve({
		port: 0,
		async fetch(req) {
			refreshTokens.push(await req.text());
			return Response.json({ access: "fresh-access", refresh: "rotated-refresh" });
		},
	});
	const extension = await writeProviderExtension(dir, `http://127.0.0.1:${tokenServer.port}/token`);
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	setAgentDir(dir.join("agent"));
	try {
		const seed = await SqliteAuthCredentialStore.open(getAgentDbPath());
		try {
			await seed.saveOAuth(PROVIDER, {
				access: "stale-access",
				refresh: "first-refresh",
				expires: Date.now() - 60_000,
			});
		} finally {
			seed.close();
		}
		const output = await captureStdout(() =>
			runAuthBrokerCommand({
				action: "refresh",
				flags: { provider: PROVIDER, json: true, extensions: [extension], noExtensions: true },
			}),
		);
		expect(JSON.parse(output)).toMatchObject({ ok: true, results: [{ ok: true, provider: PROVIDER }] });
		expect(refreshTokens).toEqual(["first-refresh"]);
	} finally {
		if (originalAgentDir) setAgentDir(originalAgentDir);
		else {
			setAgentDir(path.join(getConfigRootDir(), "agent"));
			delete process.env.PI_CODING_AGENT_DIR;
		}
	}
});

test("the broker sweep skips an extension login that refreshes only on use", async () => {
	using dir = TempDir.createSync("omp-broker-ext-on-use-");
	const refreshTokens: string[] = [];
	using tokenServer = Bun.serve({
		port: 0,
		async fetch(req) {
			refreshTokens.push(await req.text());
			return Response.json({ access: "fresh-access", refresh: "rotated-refresh" });
		},
	});
	const extension = await writeProviderExtension(dir, `http://127.0.0.1:${tokenServer.port}/token`, PROVIDER, true);
	const store = await SqliteAuthCredentialStore.open(dir.join("broker.db"));
	const storage = createBrokerAuthStorage(store);
	await storage.credentials.reload();
	await storage.credentials.set(PROVIDER, {
		type: "oauth",
		access: "stale-access",
		refresh: "first-refresh",
		expires: Date.now() + 60_000,
	} as OAuthCredential);
	await loadBrokerExtensionProviders(Settings.isolated(), { extensions: [extension], noExtensions: true }, storage);
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BEARER] });
	try {
		await new AuthBrokerRefresher({ storage }).tick();
		const result = await new AuthBrokerClient({ url: handle.url, token: BEARER }).fetchSnapshot();
		if (result.status !== 200) throw new Error("expected a snapshot");
		expect(refreshTokens).toEqual([]);
		expect(result.snapshot.credentials.find(entry => entry.provider === PROVIDER)?.rotatesInMs).toBeNull();
	} finally {
		await handle.close();
		storage.close();
		store.close();
	}
});

test.each([
	{ cmd: "check", strict: false },
	{ cmd: "check --strict", strict: true },
])("the gateway $cmd leaves an expired extension login that refreshes only on use unrefreshed", async ({ strict }) => {
	using dir = TempDir.createSync("omp-gateway-check-on-use-");
	const extension = await writeProviderExtension(dir, "http://127.0.0.1:9/token", PROVIDER, true);
	const refreshes: string[] = [];
	const store = await SqliteAuthCredentialStore.open(dir.join("broker.db"));
	// The broker host's vault, which refreshes whatever login a client asks it to.
	const storage = new AuthStorage(store, {
		refreshOAuthCredential: async (provider, _credentialId, credential) => {
			refreshes.push(provider);
			return { ...credential, access: "fresh-access", expires: Date.now() + 3_600_000 };
		},
		refreshOAuthCredentialMints: true,
	});
	await storage.credentials.reload();
	await storage.credentials.set(PROVIDER, {
		type: "oauth",
		access: "stale-access",
		refresh: "first-refresh",
		expires: Date.now() - 60_000,
	} as OAuthCredential);
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BEARER], disableRefresher: true });
	const originalAgentDir = getAgentDir();
	const restoreEnv = saveEnv([
		"OMP_AUTH_BROKER_URL",
		"OMP_AUTH_BROKER_TOKEN",
		"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
		"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
		"PI_CODING_AGENT_DIR",
		"PI_CONFIG_FILES",
	]);
	process.env.OMP_AUTH_BROKER_URL = handle.url;
	process.env.OMP_AUTH_BROKER_TOKEN = BEARER;
	process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "0";
	delete process.env.OMP_AUTH_BROKER_ACCOUNT_POOL_FILE;
	delete process.env.PI_CONFIG_FILES;
	setAgentDir(dir.join("agent"));
	resetSettingsForTest();
	try {
		const output = await captureStdout(() =>
			runAuthGatewayCommand({
				action: "check",
				flags: { json: true, strict, extensions: [extension], noExtensions: true },
			}),
		);
		const { credentials } = JSON.parse(output) as { credentials: CredentialHealthResult[] };
		expect(refreshes).toEqual([]);
		expect(credentials.find(row => row.provider === PROVIDER)).toMatchObject({
			ok: null,
			reason: "access token expired; this login refreshes only behind a request",
		});
	} finally {
		resetSettingsForTest();
		setAgentDir(originalAgentDir);
		restoreEnv();
		await handle.close();
		storage.close();
		store.close();
	}
});

test("the broker skips configured extensions with --no-extensions but loads --extension files", async () => {
	using dir = TempDir.createSync("omp-broker-no-ext-");
	const configured = await writeProviderExtension(dir, "http://127.0.0.1:9/token", CONFIGURED_PROVIDER);
	const explicit = await writeProviderExtension(dir, "http://127.0.0.1:9/token");
	await loadBrokerExtensionProviders(Settings.isolated({ extensions: [configured] }), {
		extensions: [explicit],
		noExtensions: true,
	});
	const ids = getOAuthProviders().map(provider => provider.id);
	expect(ids).toContain(PROVIDER);
	expect(ids).not.toContain(CONFIGURED_PROVIDER);
});
