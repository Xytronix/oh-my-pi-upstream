/**
 * Every impersonated backend gates its model roster on the client version omp
 * claims, so each version follows what the vendor actually published rather
 * than a constant that only moves when omp ships. For npm-distributed clients
 * "newest" must mean newest across every dist-tag: vendors put new model
 * support on `alpha`/`nightly`/`next` days before `latest`. The rest publish
 * their current build in a channel pointer, an install script, or an update
 * manifest instead.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
	compareClientVersions,
	resetClientVersionCache,
	resolveNpmClientVersion,
	resolveTextClientVersion,
	selectClientVersion,
} from "@oh-my-pi/pi-catalog/wire/client-version";
import {
	CURSOR_CLIENT_VERSION,
	ensureCursorClientVersion,
	getCursorClientVersion,
	parseCursorInstallVersion,
	resetCursorClientVersionForTest,
} from "@oh-my-pi/pi-catalog/wire/cursor";

// Shape of the live @openai/codex dist-tags document, including its
// per-platform publications.
const CODEX_TAGS = {
	latest: "0.156.1",
	alpha: "0.157.0-alpha.11",
	beta: "0.1.2505172116",
	"linux-x64": "0.156.1-linux-x64",
	"alpha-darwin-arm64": "0.157.0-alpha.11-darwin-arm64",
};

afterEach(() => {
	resetClientVersionCache();
	resetCursorClientVersionForTest();
});

describe("npm client version", () => {
	it("follows the newest published version across every channel", () => {
		expect(selectClientVersion(CODEX_TAGS, "newest")).toEqual({ build: "0.157.0-alpha.11", whole: "0.157.0" });
	});

	it("ignores per-platform publications of the same release", () => {
		expect(selectClientVersion({ latest: "0.156.1-linux-x64" }, "newest")).toBeUndefined();
	});

	it("follows only the latest tag on the stable channel", () => {
		expect(selectClientVersion(CODEX_TAGS, "stable")).toEqual({ build: "0.156.1", whole: "0.156.1" });
	});

	it("orders prereleases below their release", () => {
		expect(compareClientVersions("0.157.0-alpha.11", "0.157.0")).toBeLessThan(0);
		expect(compareClientVersions("0.157.0-alpha.11", "0.156.1")).toBeGreaterThan(0);
		expect(compareClientVersions("2.1.280", "2.1.9")).toBeGreaterThan(0);
		expect(compareClientVersions("0.62.0-nightly.20260923", "0.62.0-nightly.20260922")).toBeGreaterThan(0);
	});

	it("resolves through the registry and memoizes the answer", async () => {
		let calls = 0;
		const fetcher = (async () => {
			calls++;
			return new Response(JSON.stringify(CODEX_TAGS), { status: 200 });
		}) as unknown as typeof fetch;
		const first = await resolveNpmClientVersion("@openai/codex", "newest", { fetcher });
		const second = await resolveNpmClientVersion("@openai/codex", "newest", { fetcher });
		expect(first?.build).toBe("0.157.0-alpha.11");
		expect(second).toEqual(first!);
		expect(calls).toBe(1);
	});

	it("reports nothing when the registry is unreachable, leaving the pin in force", async () => {
		const fetcher = (async () => {
			throw new Error("offline");
		}) as unknown as typeof fetch;
		expect(await resolveNpmClientVersion("@openai/codex", "newest", { fetcher })).toBeUndefined();
	});

	it("makes no request at all when pinned", async () => {
		let calls = 0;
		const fetcher = (async () => {
			calls++;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		expect(await resolveNpmClientVersion("@openai/codex", "pinned", { fetcher })).toBeUndefined();
		expect(calls).toBe(0);
	});
});

describe("text client version", () => {
	it("falls through to the vendor's backup endpoint before giving up", async () => {
		const seen: string[] = [];
		const fetcher = (async (url: string) => {
			seen.push(url);
			return url.includes("cdn") ? new Response("nope", { status: 503 }) : new Response("1.0.41\n");
		}) as unknown as typeof fetch;
		const resolved = await resolveTextClientVersion(
			"probe",
			["https://cdn.example/stable", "https://bucket.example/stable"],
			body => body.trim(),
			{ fetcher },
		);
		expect(resolved).toBe("1.0.41");
		expect(seen).toHaveLength(2);
	});

	it("does not memoize a failed lookup, so the next pass retries", async () => {
		let calls = 0;
		const fetcher = (async () => {
			calls++;
			return calls === 1 ? new Response("", { status: 500 }) : new Response("1.0.42\n");
		}) as unknown as typeof fetch;
		expect(
			await resolveTextClientVersion("retry", ["https://x.example"], body => body.trim(), { fetcher }),
		).toBeUndefined();
		expect(await resolveTextClientVersion("retry", ["https://x.example"], body => body.trim(), { fetcher })).toBe(
			"1.0.42",
		);
	});
});

describe("cursor cli client version", () => {
	// Cursor names the build it is about to download; nothing else states it.
	const INSTALLER = [
		"#!/usr/bin/env bash",
		'DOWNLOAD_URL="https://downloads.cursor.com/lab/2026.09.18-9a7762b/${OS}/${ARCH}/agent-cli-package.tar.gz"',
	].join("\n");

	it("extracts the build from the install script in header form", () => {
		expect(parseCursorInstallVersion(INSTALLER)).toBe("cli-2026.09.18-9a7762b");
		expect(parseCursorInstallVersion("nothing to see")).toBeUndefined();
	});

	it("adopts the published build", async () => {
		const fetcher = (async () => new Response(INSTALLER)) as unknown as typeof fetch;
		await ensureCursorClientVersion("newest", { fetcher });
		expect(getCursorClientVersion()).toBe("cli-2026.09.18-9a7762b");
	});

	it("keeps the compiled-in build when the installer is unreachable", async () => {
		const fetcher = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
		await ensureCursorClientVersion("newest", { fetcher });
		expect(getCursorClientVersion()).toBe(CURSOR_CLIENT_VERSION);
	});
});
