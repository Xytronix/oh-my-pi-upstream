/**
 * Who may call Spotlight, in one place: the auxiliary-model policy gate, clients built on it, and what is known of a
 * session's access without the network. Shaping, `find`, compaction, and `omp spot` all go through these, and
 * {@link rankerSessionAccess} answers the same for whichever ranker `spotlight.ranker` picks.
 */
import { stencilCloudUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { cfgNoSpotlight, cfgOffline } from "../config/auxiliary-model-policy";
import type { Settings } from "../config/settings";
import { resolveJudgmentEnabled, resolvePrivacyMode } from "../decision/resolve";
import type { AuthStorage } from "../session/auth-storage";
import { peekStencilAuth, type StencilCredential } from "../stencil/credential";
import { SpotlightClient, spotlightAccess, spotlightCredentialScope } from "./client";
import {
	cfgSpotlightExperimentEnabled,
	cfgSpotlightModel,
	cfgSpotlightRanker,
	cfgSpotlightTimeoutMs,
	cfgSpotlightUrl,
} from "./settings";

/**
 * Whether settings permit Spotlight requests to `url`. Nothing calls Spotlight unless `spotlight.experiment.enabled`;
 * `models.noSpotlight` / `models.offline` forbid it too, except to the default endpoint for a session whose model
 * Stencil itself serves (`sessionProvider` is `stencil`).
 */
export function spotlightAllowed(
	settings: Settings,
	sessionProvider?: string,
	url = cfgSpotlightUrl.get(settings),
): boolean {
	return (
		cfgSpotlightExperimentEnabled.get(settings) &&
		((!cfgNoSpotlight.get(settings) && !cfgOffline.get(settings)) ||
			(url === stencilCloudUrl("/v1/spotlight") && sessionProvider === "stencil"))
	);
}

/** Options for {@link createSpotlightClient}. */
export interface CreateSpotlightClientOptions {
	/** Provider of the session's model, read per request; omitted outside a session. */
	sessionProvider?: () => string | undefined;
	/** The agent session id, read per request; omitted outside a session. */
	sessionId?: () => string | undefined;
	/** Defaults to a {@link StencilCredential} on the stored stencil.so login. */
	credential?: StencilCredential;
	/** Defaults to `spotlight.timeoutMs`. */
	timeoutMs?: number;
}

/**
 * A {@link SpotlightClient} on `settings`' endpoint and model, gated per request by {@link spotlightAllowed}, sharing
 * access verdicts with every omp process through agent.db.
 */
export function createSpotlightClient(settings: Settings, options: CreateSpotlightClientOptions = {}): SpotlightClient {
	const url = cfgSpotlightUrl.get(settings);
	const storage = settings.getStorage();
	return new SpotlightClient({
		url,
		model: cfgSpotlightModel.get(settings),
		timeoutMs: options.timeoutMs ?? cfgSpotlightTimeoutMs.get(settings),
		credential: options.credential,
		allowRequest: () => spotlightAllowed(settings, options.sessionProvider?.(), url),
		sessionId: options.sessionId,
		storage,
		...(storage && { probeLockPath: `${getAgentDbPath(settings.getAgentDir())}.spotlight-access` }),
	});
}

/** What is known, without the network, of whether Spotlight serves a session; see {@link spotlightSessionAccess}. */
export type SpotlightSessionAccess = "granted" | "unknown" | "unavailable";

/**
 * What is known, without hitting the network, of whether Spotlight serves this session:
 * - `unavailable`: {@link spotlightAllowed} forbids it, no Stencil credential for the endpoint exists (see
 *   {@link peekStencilAuth}), or Cloud refused the account (403 `waitlisted`/`forbidden`, or a 402).
 * - `granted`: permitted, and the account's verdict ({@link spotlightAccess}, shared through agent.db) grants it.
 * - `unknown`: permitted and credentialed, but no verdict for the account stands.
 */
export function spotlightSessionAccess(
	settings: Settings,
	authStorage?: AuthStorage,
	sessionProvider?: string,
	env: Record<string, string | undefined> = process.env,
): SpotlightSessionAccess {
	const url = cfgSpotlightUrl.get(settings);
	if (!spotlightAllowed(settings, sessionProvider, url)) return "unavailable";
	const auth = peekStencilAuth(authStorage, env, spotlightCredentialScope(url));
	if (auth.status === "missing") return "unavailable";
	if (auth.status === "unknown" || !auth.token) return "unknown";
	const access = spotlightAccess(url, auth.token, settings.getStorage());
	return access === "denied" ? "unavailable" : access;
}

/**
 * Whether judgment policy lets the session's `judge` role rank: `judgment.enabled` and `full-context` privacy, the
 * checks every judgment repeats at call time. Candidates are not checked: a role naming a prompted chat model ranks
 * too, and a role without one fails its ranking as `no_judge`.
 */
export function judgeRankingAllowed(settings: Settings): boolean {
	return resolveJudgmentEnabled(settings) && resolvePrivacyMode(settings) === "full-context";
}

/**
 * {@link spotlightSessionAccess} for the ranker `spotlight.ranker` picks, without the network: under `judge` only
 * {@link judgeRankingAllowed} decides and Stencil is never consulted; under `auto` the judge answers whenever Stencil
 * is not known to, so a missing, unknown or refused account still ranks.
 */
export function rankerSessionAccess(
	settings: Settings,
	authStorage?: AuthStorage,
	sessionProvider?: string,
	env: Record<string, string | undefined> = process.env,
): SpotlightSessionAccess {
	const ranker = cfgSpotlightRanker.get(settings);
	if (ranker === "spotlight") return spotlightSessionAccess(settings, authStorage, sessionProvider, env);
	if (judgeRankingAllowed(settings)) return "granted";
	return ranker === "judge" ? "unavailable" : spotlightSessionAccess(settings, authStorage, sessionProvider, env);
}
