/**
 * Resolve the vendor CLI versions omp reports on the wire, at runtime.
 *
 * Every one of these backends gates model availability on the client version it
 * is told about, so a pinned constant hides new SKUs until omp itself ships a
 * release. Each vendor publishes its current version somewhere machine-readable,
 * just never in the same shape:
 *
 * - npm dist-tags — OpenCode ({@link resolveNpmClientVersion}); Codex, Claude
 *   Code and Gemini CLI track npm through `client-version-lookup.ts`, which
 *   reuses {@link selectClientVersion} for its `newest` channel
 * - a channel pointer serving a bare version string — Grok Build
 * - a version embedded in the official install script — Cursor CLI
 *
 * The last two share {@link resolveTextClientVersion}: fetch a small document,
 * pull the version out of it, memoize. Antigravity's update manifest is tracked
 * by `client-version-lookup.ts` too.
 *
 * "Newest" deliberately means the highest version published under ANY dist-tag,
 * not the `latest` tag: vendors ship new model support on their pre-release
 * trains first (Codex `alpha`, Gemini CLI `nightly`, Claude Code `next`), and
 * `latest` can trail by days. The dist-tags document is a few hundred bytes,
 * unlike the full packument, so this stays cheap enough to do at discovery time.
 *
 * Discovery is best-effort: a failure leaves the caller's pin in place, which is
 * always a valid client.
 */
import type { FetchImpl } from "@oh-my-pi/pi-utils";

const FETCH_TIMEOUT_MS = 5_000;
/** Re-check at most hourly: a vendor release is news, not a per-request fact. */
const CACHE_TTL_MS = 60 * 60_000;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
/**
 * Per-platform publications (`0.156.1-linux-x64`, `…-darwin-arm64-musl`) carry
 * the platform in the prerelease slot. They are the same release, not a newer
 * one, and the vendor's own client never reports them.
 */
const PLATFORM_PRERELEASE = /\b(linux|darwin|win32|windows|musl|x64|arm64|ia32|universal)\b/i;

/**
 * Which published channel to imitate. `newest` follows whatever the vendor
 * pushed last, including pre-releases; `stable` follows the `latest` tag only;
 * `pinned` performs no lookup at all.
 */
export type ClientVersionChannel = "pinned" | "stable" | "newest";

/** A version split into its wire forms. */
export interface ResolvedClientVersion {
	/** Full published version, prerelease included — what a CLI reports as its build. */
	build: string;
	/** `MAJOR.MINOR.PATCH`, which is what version-gated query parameters take. */
	whole: string;
}

interface Entry {
	value: unknown;
	expiresAt: number;
}

const cache = new Map<string, Entry>();
const inFlight = new Map<string, Promise<unknown>>();

/** Drop memoized versions so the next call re-resolves. */
export function resetClientVersionCache(): void {
	cache.clear();
	inFlight.clear();
}

/**
 * Run `load` at most once per cache window and at most once concurrently per
 * `key`. Only successes are memoized: a vendor endpoint that was unreachable
 * once must not hold the caller on its offline fallback for the whole window.
 */
async function memoize<T>(key: string, now: number, load: () => Promise<T | undefined>): Promise<T | undefined> {
	const cached = cache.get(key);
	if (cached && cached.expiresAt > now) return cached.value as T;
	const pending = inFlight.get(key) as Promise<T | undefined> | undefined;
	if (pending) return pending;
	const request = (async () => {
		try {
			const value = await load();
			if (value !== undefined) cache.set(key, { value, expiresAt: now + CACHE_TTL_MS });
			return value;
		} finally {
			inFlight.delete(key);
		}
	})();
	inFlight.set(key, request);
	return request;
}

/**
 * Fetch a small vendor document. Network failure, timeout, and any non-2xx are
 * the same outcome: no answer, caller keeps its pin.
 */
async function fetchText(
	url: string,
	options?: { fetcher?: FetchImpl; signal?: AbortSignal; headers?: Record<string, string> },
): Promise<string | undefined> {
	try {
		const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
		const response = await (options?.fetcher ?? fetch)(url, {
			headers: options?.headers,
			signal: options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
		});
		if (!response.ok) return undefined;
		return await response.text();
	} catch {
		return undefined;
	}
}

/** Standard semver precedence, including prerelease ordering. */
export function compareClientVersions(a: string, b: string): number {
	const left = SEMVER.exec(a);
	const right = SEMVER.exec(b);
	if (!left || !right) return 0;
	for (let index = 1; index <= 3; index++) {
		const diff = Number(left[index]) - Number(right[index]);
		if (diff !== 0) return diff;
	}
	// A release outranks any prerelease of the same core version.
	if (!left[4] && right[4]) return 1;
	if (left[4] && !right[4]) return -1;
	if (!left[4] || !right[4]) return 0;
	const leftParts = left[4].split(".");
	const rightParts = right[4].split(".");
	for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
		const lp = leftParts[index];
		const rp = rightParts[index];
		if (lp === undefined) return -1;
		if (rp === undefined) return 1;
		const bothNumeric = /^\d+$/.test(lp) && /^\d+$/.test(rp);
		const diff = bothNumeric ? Number(lp) - Number(rp) : lp === rp ? 0 : lp < rp ? -1 : 1;
		if (diff !== 0) return diff;
	}
	return 0;
}

/** Highest usable version among a dist-tags document, per `channel`. */
export function selectClientVersion(
	distTags: Record<string, unknown>,
	channel: ClientVersionChannel,
): ResolvedClientVersion | undefined {
	const candidates: string[] = [];
	for (const [tag, published] of Object.entries(distTags)) {
		if (typeof published !== "string") continue;
		const match = SEMVER.exec(published);
		if (!match) continue;
		if (match[4] && PLATFORM_PRERELEASE.test(match[4])) continue;
		if (channel === "stable" && tag !== "latest") continue;
		candidates.push(published);
	}
	const build = candidates.sort(compareClientVersions).at(-1);
	if (!build) return undefined;
	return { build, whole: build.split("-")[0]! };
}

/**
 * Newest version `pkg` has published for `channel`. Returns undefined when the
 * registry is unreachable or publishes nothing usable.
 */
export async function resolveNpmClientVersion(
	pkg: string,
	channel: ClientVersionChannel,
	options?: { fetcher?: FetchImpl; signal?: AbortSignal; now?: () => number },
): Promise<ResolvedClientVersion | undefined> {
	if (channel === "pinned") return undefined;
	return memoize(`npm:${pkg}:${channel}`, (options?.now ?? Date.now)(), async () => {
		const body = await fetchText(`https://registry.npmjs.org/-/package/${encodeURIComponent(pkg)}/dist-tags`, {
			...options,
			headers: { Accept: "application/json" },
		});
		if (body === undefined) return undefined;
		let distTags: unknown;
		try {
			distTags = JSON.parse(body);
		} catch {
			return undefined;
		}
		if (typeof distTags !== "object" || distTags === null || Array.isArray(distTags)) return undefined;
		return selectClientVersion(distTags as Record<string, unknown>, channel);
	});
}

/**
 * Version a vendor advertises in a small text document: a channel pointer
 * serving a bare version, an install script with the current build in its
 * download URL, or an update manifest.
 *
 * `urls` are tried in order and count as one lookup, so a vendor's own
 * CDN-fronted endpoint and the direct bucket behind it can both be listed —
 * exactly what those vendors' installers do when the front door is blocked.
 */
export async function resolveTextClientVersion(
	key: string,
	urls: readonly string[],
	extract: (body: string) => string | undefined,
	options?: { fetcher?: FetchImpl; signal?: AbortSignal; now?: () => number; headers?: Record<string, string> },
): Promise<string | undefined> {
	return memoize(`text:${key}`, (options?.now ?? Date.now)(), async () => {
		for (const url of urls) {
			const body = await fetchText(url, options);
			if (body === undefined) continue;
			const version = extract(body);
			if (version) return version;
		}
		return undefined;
	});
}
