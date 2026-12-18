import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { setAntigravityFetchForTesting } from "@oh-my-pi/pi-catalog/wire/antigravity-http";
import { setClientVersionChannel } from "@oh-my-pi/pi-catalog/wire/client-version-lookup";
import {
	DEFAULT_ANTIGRAVITY_CLI_VERSION,
	DEFAULT_ANTIGRAVITY_VERSION,
	encodeAntigravityServiceTierHeader,
	ensureAntigravityVersion,
	getAntigravityCliManifestKey,
	getAntigravityPlatform,
	getAntigravitySubclient,
	getAntigravityUserAgent,
	getAntigravityVersion,
	parseAntigravityCliManifestVersion,
	refreshAntigravityVersion,
	resetAntigravityVersionForTest,
} from "@oh-my-pi/pi-catalog/wire/gemini-headers";

const RETRY_WINDOW_MS = 10 * 60_000;
const RECHECK_WINDOW_MS = 60 * 60_000;
let clock = Date.now();
const savedVersion = process.env.PI_AI_ANTIGRAVITY_VERSION;
const savedSubclient = process.env.PI_AI_ANTIGRAVITY_SUBCLIENT;

/** Answers the manifest lookups, which the helper would send, from `respond` until the next call. */
function serveManifests(respond: () => Promise<Response>): { calls: () => number } {
	let calls = 0;
	setAntigravityFetchForTesting(() => {
		calls++;
		return respond();
	});
	return { calls: () => calls };
}

/** The test preload's stand-in for the helper, put back after a test replaced it. */
const preloadFetch = setAntigravityFetchForTesting(undefined);
setAntigravityFetchForTesting(preloadFetch);

function manifest(version: string): Response {
	return new Response(`version: ${version}\npath: Antigravity-${version}.zip\n`);
}

function advance(ms: number): void {
	clock += ms;
	setSystemTime(new Date(clock));
}

/** Lets a background re-check whose manifest already answered finish updating the cache. */
async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

// The hub's YAML manifest drives these lookups; the CLI's JSON manifest has its own test below.
describe("ensureAntigravityVersion", () => {
	beforeEach(() => {
		setClientVersionChannel("newest");
		delete process.env.PI_AI_ANTIGRAVITY_VERSION;
		process.env.PI_AI_ANTIGRAVITY_SUBCLIENT = "hub";
		resetAntigravityVersionForTest();
		clock = Date.now();
		setSystemTime(new Date(clock));
	});

	afterEach(() => {
		setClientVersionChannel("pinned");
		resetAntigravityVersionForTest();
		setAntigravityFetchForTesting(preloadFetch);
		setSystemTime();
		if (savedVersion === undefined) delete process.env.PI_AI_ANTIGRAVITY_VERSION;
		else process.env.PI_AI_ANTIGRAVITY_VERSION = savedVersion;
		if (savedSubclient === undefined) delete process.env.PI_AI_ANTIGRAVITY_SUBCLIENT;
		else process.env.PI_AI_ANTIGRAVITY_SUBCLIENT = savedSubclient;
	});

	it("does not refetch a failed manifest until the retry window passes", async () => {
		const { calls } = serveManifests(async () => new Response("unavailable", { status: 503 }));

		await ensureAntigravityVersion();
		await ensureAntigravityVersion();
		expect(calls()).toBe(1);

		advance(RETRY_WINDOW_MS + 1);
		await ensureAntigravityVersion();
		expect(calls()).toBe(2);
	});

	it("lets an aborted caller stop waiting without cancelling the shared lookup", async () => {
		const release = Promise.withResolvers<Response>();
		const { calls } = serveManifests(() => release.promise);
		const controller = new AbortController();

		const aborted = ensureAntigravityVersion(controller.signal);
		let concurrentSettled = false;
		const concurrent = ensureAntigravityVersion().then(() => {
			concurrentSettled = true;
		});
		controller.abort();
		await aborted;

		expect(concurrentSettled).toBe(false);
		expect(calls()).toBe(1);

		release.resolve(new Response("unavailable", { status: 503 }));
		await concurrent;
		expect(calls()).toBe(1);
	});

	it("reports the pinned current client version when no manifest lookup succeeded", async () => {
		serveManifests(async () => new Response("unavailable", { status: 503 }));

		await ensureAntigravityVersion();

		expect(DEFAULT_ANTIGRAVITY_VERSION).toBe("2.41.3");
		expect(getAntigravityVersion()).toBe("2.41.3");
		expect(getAntigravityUserAgent()).toStartWith("antigravity/hub/2.41.3 (aidev_client; ");
	});

	it("does not refetch a discovered version inside the re-check window", async () => {
		const { calls } = serveManifests(async () => manifest("9.1.0"));

		await ensureAntigravityVersion();
		expect(getAntigravityVersion()).toBe("9.1.0");
		advance(RECHECK_WINDOW_MS - 1);
		await ensureAntigravityVersion();
		expect(calls()).toBe(1);
	});

	it("re-checks in the background after the window, without holding the caller, and adopts a newer release", async () => {
		serveManifests(async () => manifest("9.2.0"));
		await ensureAntigravityVersion();
		expect(getAntigravityVersion()).toBe("9.2.0");

		advance(RECHECK_WINDOW_MS + 1);
		const release = Promise.withResolvers<Response>();
		const { calls } = serveManifests(() => release.promise);
		const recheck = ensureAntigravityVersion();
		// The stale call settles before the manifest answers; the old version stays in use meanwhile.
		const settledFirst = await Promise.race([recheck.then(() => true), Promise.resolve().then(() => false)]);
		expect(settledFirst).toBe(true);
		expect(calls()).toBe(1);
		expect(getAntigravityVersion()).toBe("9.2.0");

		release.resolve(manifest("9.3.0"));
		await flushMicrotasks();
		expect(getAntigravityVersion()).toBe("9.3.0");
	});

	it("keeps the discovered version after a failed re-check and backs off", async () => {
		serveManifests(async () => manifest("9.4.0"));
		await ensureAntigravityVersion();

		advance(RECHECK_WINDOW_MS + 1);
		const { calls } = serveManifests(async () => new Response("unavailable", { status: 503 }));
		await ensureAntigravityVersion();
		await flushMicrotasks();
		expect(calls()).toBe(1);
		expect(getAntigravityVersion()).toBe("9.4.0");

		await ensureAntigravityVersion();
		expect(calls()).toBe(1);
		advance(RETRY_WINDOW_MS + 1);
		await ensureAntigravityVersion();
		expect(calls()).toBe(2);
	});

	it("neither checks the manifest nor reports a discovered version on the pinned channel", async () => {
		const { calls } = serveManifests(async () => manifest("9.5.0"));
		await ensureAntigravityVersion();
		expect(getAntigravityVersion()).toBe("9.5.0");

		setClientVersionChannel("pinned");
		try {
			advance(RECHECK_WINDOW_MS + 1);
			await refreshAntigravityVersion();
			expect(calls()).toBe(1);
			expect(getAntigravityVersion()).toBe(DEFAULT_ANTIGRAVITY_VERSION);
		} finally {
			setClientVersionChannel("newest");
		}
	});
});

describe("getAntigravityPlatform", () => {
	it("reports the native hub build shipped for each host OS, not the host arch", () => {
		expect(getAntigravityPlatform("darwin", "hub", "x64")).toEqual({ os: "darwin", arch: "arm64" });
		expect(getAntigravityPlatform("linux", "hub", "arm64")).toEqual({ os: "linux", arch: "amd64" });
		expect(getAntigravityPlatform("win32", "hub", "arm64")).toEqual({ os: "windows", arch: "amd64" });
	});

	it("falls back to the Linux build on an OS without a native client", () => {
		expect(getAntigravityPlatform("freebsd", "hub")).toEqual({ os: "linux", arch: "amd64" });
		expect(getAntigravityPlatform("freebsd", "cli", "arm64")).toEqual({ os: "linux", arch: "arm64" });
	});

	it("follows the host arch for the CLI except on macOS, which ships arm64 only", () => {
		expect(getAntigravityPlatform("linux", "cli", "arm64")).toEqual({ os: "linux", arch: "arm64" });
		expect(getAntigravityPlatform("linux", "cli", "x64")).toEqual({ os: "linux", arch: "amd64" });
		expect(getAntigravityPlatform("win32", "cli", "arm64")).toEqual({ os: "windows", arch: "arm64" });
		expect(getAntigravityPlatform("win32", "cli", "x64")).toEqual({ os: "windows", arch: "amd64" });
		expect(getAntigravityPlatform("darwin", "cli", "x64")).toEqual({ os: "darwin", arch: "arm64" });
	});
});

describe("Antigravity subclient identity", () => {
	const ENV_NAMES = [
		"PI_AI_ANTIGRAVITY_SUBCLIENT",
		"PI_AI_ANTIGRAVITY_VERSION",
		"PI_AI_ANTIGRAVITY_CL",
		"PI_AI_ANTIGRAVITY_OS",
		"PI_AI_ANTIGRAVITY_ARCH",
		"PI_AI_ANTIGRAVITY_AUTH_METHOD",
		"PI_AI_ANTIGRAVITY_PURPOSE",
	] as const;
	const saved = ENV_NAMES.map(name => [name, process.env[name]] as const);

	beforeEach(() => {
		setClientVersionChannel("newest");
		for (const name of ENV_NAMES) delete process.env[name];
		resetAntigravityVersionForTest();
	});

	afterEach(() => {
		setClientVersionChannel("pinned");
		resetAntigravityVersionForTest();
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	it("identifies as the agy CLI unless PI_AI_ANTIGRAVITY_SUBCLIENT is hub", () => {
		expect(getAntigravitySubclient()).toBe("cli");
		process.env.PI_AI_ANTIGRAVITY_SUBCLIENT = "desktop";
		expect(getAntigravitySubclient()).toBe("cli");
		process.env.PI_AI_ANTIGRAVITY_OS = "linux";
		process.env.PI_AI_ANTIGRAVITY_ARCH = "arm64";
		expect(getAntigravityVersion()).toBe(DEFAULT_ANTIGRAVITY_CLI_VERSION);
		// The captured agy consumer-OAuth header shape, with the pinned 1.6.0 changelist.
		expect(getAntigravityUserAgent()).toBe(
			"antigravity/cli/1.6.0 (aidev_client; os_type=linux; arch=arm64; cl=1046865824; auth_method=consumer)",
		);

		process.env.PI_AI_ANTIGRAVITY_SUBCLIENT = "hub";
		process.env.PI_AI_ANTIGRAVITY_ARCH = "amd64";
		expect(getAntigravitySubclient()).toBe("hub");
		expect(getAntigravityVersion()).toBe(DEFAULT_ANTIGRAVITY_VERSION);
		expect(getAntigravityUserAgent()).toBe(
			"antigravity/hub/2.41.3 (aidev_client; os_type=linux; arch=amd64; cl=1047239238)",
		);
	});

	it("defaults auth_method to consumer for the CLI only, and appends purpose only when set", () => {
		process.env.PI_AI_ANTIGRAVITY_OS = "linux";
		process.env.PI_AI_ANTIGRAVITY_ARCH = "arm64";
		expect(getAntigravityUserAgent()).toEndWith("; cl=1046865824; auth_method=consumer)");
		expect(getAntigravityUserAgent()).not.toContain("purpose=");

		process.env.PI_AI_ANTIGRAVITY_AUTH_METHOD = "gateway";
		expect(getAntigravityUserAgent()).toBe(
			"antigravity/cli/1.6.0 (aidev_client; os_type=linux; arch=arm64; cl=1046865824; auth_method=gateway)",
		);

		process.env.PI_AI_ANTIGRAVITY_PURPOSE = "test-purpose";
		expect(getAntigravityUserAgent()).toEndWith("; auth_method=gateway; purpose=test-purpose)");

		process.env.PI_AI_ANTIGRAVITY_SUBCLIENT = "hub";
		delete process.env.PI_AI_ANTIGRAVITY_AUTH_METHOD;
		expect(getAntigravityUserAgent()).not.toContain("auth_method=");
		expect(getAntigravityUserAgent()).toEndWith("; cl=1047239238; purpose=test-purpose)");
	});

	it("maps the host to the CLI updater's manifest key", () => {
		expect(getAntigravityCliManifestKey("linux", "x64", false)).toBe("linux_amd64");
		expect(getAntigravityCliManifestKey("linux", "arm64", false)).toBe("linux_arm64");
		expect(getAntigravityCliManifestKey("linux", "x64", true)).toBe("linux_amd64_musl");
		expect(getAntigravityCliManifestKey("linux", "arm64", true)).toBe("linux_arm64_musl");
		expect(getAntigravityCliManifestKey("darwin", "x64", false)).toBe("darwin_arm64");
		expect(getAntigravityCliManifestKey("darwin", "arm64", true)).toBe("darwin_arm64");
		expect(getAntigravityCliManifestKey("win32", "x64", false)).toBe("windows_amd64");
		expect(getAntigravityCliManifestKey("win32", "arm64", false)).toBe("windows_arm64");
	});

	it("parses only a release version from the CLI manifest", () => {
		expect(parseAntigravityCliManifestVersion({ version: "1.6.0", url: "https://x.test/agy", sha512: "ab" })).toBe(
			"1.6.0",
		);
		expect(parseAntigravityCliManifestVersion({ version: "1.6.0-rc.1" })).toBeNull();
		expect(parseAntigravityCliManifestVersion({ version: 1 })).toBeNull();
		expect(parseAntigravityCliManifestVersion(null)).toBeNull();
	});

	it("discovers the CLI release from the host's JSON manifest", async () => {
		// Default subclient: the CLI.
		const requests: [string, unknown, unknown][] = [];
		setAntigravityFetchForTesting((input, init) => {
			requests.push([String(input), (init as { client?: unknown } | undefined)?.client, init?.headers]);
			return Promise.resolve(Response.json({ version: "1.7.2", url: "https://x.test/agy", sha512: "ab" }));
		});
		try {
			await ensureAntigravityVersion();
		} finally {
			setAntigravityFetchForTesting(preloadFetch);
		}

		// agy's updater client (Go's default, HTTP/2) sends no header of its own.
		expect(requests).toEqual([
			[
				`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${getAntigravityCliManifestKey()}.json`,
				"updater",
				undefined,
			],
		]);

		expect(getAntigravityVersion()).toBe("1.7.2");
		expect(getAntigravityUserAgent()).toStartWith("antigravity/cli/1.7.2 (aidev_client; ");
		// The hub keeps its own (pinned) version.
		process.env.PI_AI_ANTIGRAVITY_SUBCLIENT = "hub";
		expect(getAntigravityVersion()).toBe(DEFAULT_ANTIGRAVITY_VERSION);
	});
});

describe("encodeAntigravityServiceTierHeader", () => {
	it("encodes the proto path as field 1 of a length-delimited message", () => {
		const path = "antigravity.cli.env_prod.tier_paid";
		const decoded = Buffer.from(encodeAntigravityServiceTierHeader(path), "base64");
		expect([...decoded.subarray(0, 2)]).toEqual([0x0a, path.length]);
		expect(decoded.subarray(2).toString("utf8")).toBe(path);
	});

	it("writes a multi-byte varint length for long paths", () => {
		const path = "x".repeat(300);
		const decoded = Buffer.from(encodeAntigravityServiceTierHeader(path), "base64");
		// 300 = 0b10_0101100 → varint 0xac 0x02.
		expect([...decoded.subarray(0, 3)]).toEqual([0x0a, 0xac, 0x02]);
		expect(decoded.length).toBe(303);
	});
});
