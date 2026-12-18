/**
 * `PI_AI_ANTIGRAVITY_REFRESH=session` (the default): the one google-antigravity
 * account an omp session uses stays fresh as Google's agy CLI (1.5.26) keeps its
 * own while it runs, measured on the wire:
 *
 * - agy refreshes its access token 5 minutes before Google's expiry while open,
 *   idle or not, and sends nothing once closed. The stored expiry already sits
 *   at that point (the provider's `skew-ms`), so the session refreshes there,
 *   through the store's (or broker's) single-flighted refresh of that one row.
 * - agy fetches its model list every 6 minutes while open; the session has the
 *   registry's discovery do the same on a fixed clock from when it started.
 *
 * It starts once the session has google-antigravity selected or has sent a chat
 * request with it, and stops when the session ends. Other pooled accounts are
 * never refreshed, and while the provider's cooldown latch holds nothing is
 * sent; the next chat request resumes it. Processes without a session (auth
 * gateway, broker, `omp models`, `omp usage`) never create one.
 */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { antigravityRefreshMode } from "@oh-my-pi/pi-catalog/compat/auth";

const PROVIDER = "google-antigravity";

/** How often agy fetches its model list while it runs. */
export const MODEL_LIST_INTERVAL_MS = 6 * 60_000;

/** What the session refresh needs from the session's model registry. */
export interface AntigravitySessionRegistry {
	readonly authStorage: AuthStorage;
	refreshProvider(providerId: string, strategy: "online"): Promise<void>;
}

export interface AntigravitySessionRefreshOptions {
	registry: AntigravitySessionRegistry;
	/** The session id, read when the account is resolved (it changes on session switch). */
	sessionId: () => string;
	/** Model-list interval; tests shorten it. */
	modelListIntervalMs?: number;
}

/** A timer that does not keep the process alive. */
function timer(delayMs: number, run: () => void): NodeJS.Timeout {
	const handle = setTimeout(run, Math.max(0, delayMs));
	handle.unref();
	return handle;
}

export class AntigravitySessionRefresh {
	readonly #registry: AntigravitySessionRegistry;
	readonly #sessionId: () => string;
	readonly #modelListIntervalMs: number;
	/** Stored row of the account the session uses. */
	#credentialId: number | undefined;
	#tokenTimer: NodeJS.Timeout | undefined;
	#modelTimer: NodeJS.Timeout | undefined;
	#refreshing: Promise<void> | undefined;
	#stopped = false;

	constructor(options: AntigravitySessionRefreshOptions) {
		this.#registry = options.registry;
		this.#sessionId = options.sessionId;
		this.#modelListIntervalMs = options.modelListIntervalMs ?? MODEL_LIST_INTERVAL_MS;
	}

	/** The session's selected model changed (or the session started) with `provider`. */
	selected(provider: string | undefined): void {
		if (provider === PROVIDER) this.used();
	}

	/** The session sent a chat request with google-antigravity: keep the account behind it fresh. */
	used(): void {
		if (this.#stopped || antigravityRefreshMode() !== "session") return;
		const credentialId = this.#sessionAccount() ?? this.#credentialId;
		if (credentialId === undefined) return;
		if (credentialId !== this.#credentialId) {
			this.#clearTimers();
			this.#credentialId = credentialId;
		}
		if (!this.#tokenTimer && !this.#refreshing) this.#armToken();
		this.#modelTimer ??= this.#armModels();
	}

	/** The session ended: nothing more is sent for it. */
	stop(): void {
		this.#stopped = true;
		this.#credentialId = undefined;
		this.#clearTimers();
	}

	#clearTimers(): void {
		clearTimeout(this.#tokenTimer);
		clearTimeout(this.#modelTimer);
		this.#tokenTimer = undefined;
		this.#modelTimer = undefined;
	}

	/** Refresh when the stored token reaches its stored expiry (Google's minus agy's 5 minutes). */
	#armToken(): void {
		clearTimeout(this.#tokenTimer);
		this.#tokenTimer = undefined;
		const expires = this.#storedExpiry();
		if (expires === undefined) return;
		this.#tokenTimer = timer(expires - Date.now(), () => {
			this.#tokenTimer = undefined;
			this.#refreshing ??= this.#refreshOnce().finally(() => {
				this.#refreshing = undefined;
			});
		});
	}

	async #refreshOnce(): Promise<void> {
		const credentialId = this.#credentialId;
		if (credentialId === undefined) return;
		// Refreshed since the timer was set (a chat request, another omp process): wait for the new expiry.
		const due = this.#storedExpiry();
		if (due !== undefined && due > Date.now()) return this.#armToken();
		// The store refreshes that one row (through the broker when there is one) and keeps the result;
		// a paused provider refuses, which ends the keep-alive until the next chat request.
		await this.#registry.authStorage.oauth
			.accessById(PROVIDER, credentialId, { respectCooldown: true })
			.catch(() => undefined);
		if (this.#stopped || this.#credentialId !== credentialId || this.#tokenTimer) return;
		// A refresh that left no valid token (refused, paused, or the login removed) waits for a chat request.
		const expires = this.#storedExpiry();
		if (expires !== undefined && expires > Date.now()) this.#armToken();
	}

	/** Have the registry's discovery fetch the model list every interval while the session runs. */
	#armModels(): NodeJS.Timeout {
		return timer(this.#modelListIntervalMs, () => {
			this.#modelTimer = undefined;
			void this.#fetchModels();
		});
	}

	async #fetchModels(): Promise<void> {
		const credentialId = this.#credentialId;
		if (this.#stopped || credentialId === undefined) return;
		// As agy's token source does, the account's token is made valid (refreshed when due) before the call;
		// a paused provider refuses, and a lapsed account waits for the next chat request.
		const access = await this.#registry.authStorage.oauth
			.accessById(PROVIDER, credentialId, { respectCooldown: true })
			.catch(() => undefined);
		if (access?.ok && !this.#stopped && this.#credentialId === credentialId) {
			await this.#registry.refreshProvider(PROVIDER, "online").catch(() => undefined);
		}
		if (!this.#stopped && this.#credentialId === credentialId && !this.#modelTimer) {
			this.#modelTimer = this.#armModels();
		}
	}

	#storedExpiry(): number | undefined {
		const credentialId = this.#credentialId;
		if (credentialId === undefined) return undefined;
		const row = this.#registry.authStorage.credentials.list(PROVIDER).find(entry => entry.id === credentialId);
		return row?.credential.type === "oauth" ? row.credential.expires : undefined;
	}

	/** The account the store keeps for this session, else the only stored one; none until it picks among several. */
	#sessionAccount(): number | undefined {
		const accounts = this.#registry.authStorage.oauth.accounts(PROVIDER, this.#sessionId());
		return (accounts.find(account => account.active) ?? (accounts.length === 1 ? accounts[0] : undefined))
			?.credentialId;
	}
}
