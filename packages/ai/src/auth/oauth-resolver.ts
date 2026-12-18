import type { ApiKeyResolver } from "../auth-retry";
import * as AIError from "../error";

const oauthCredentialResolvers = new WeakMap<ApiKeyResolver, string>();
/** Survives duplicate `pi-ai` copies in a compiled binary (WeakMap identity does not). */
const OAUTH_RESOLVER_PROVIDER = Symbol.for("oh-my-pi.oauthCredentialResolver");

/** Mark `resolver` as the trusted OAuth-only credential source for `provider`. */
export function brandOAuthCredentialResolver(resolver: ApiKeyResolver, provider: string): ApiKeyResolver {
	oauthCredentialResolvers.set(resolver, provider);
	(resolver as ApiKeyResolver & { [OAUTH_RESOLVER_PROVIDER]?: string })[OAUTH_RESOLVER_PROVIDER] = provider;
	return resolver;
}

/** True when `resolver` was minted by this storage as `provider`'s OAuth-only resolver. */
export function isOAuthCredentialResolver(resolver: ApiKeyResolver, provider: string): boolean {
	if (oauthCredentialResolvers.get(resolver) === provider) return true;
	return (resolver as ApiKeyResolver & { [OAUTH_RESOLVER_PROVIDER]?: string })[OAUTH_RESOLVER_PROVIDER] === provider;
}

/**
 * Pre-resolve the first credential so the initial request does not pay the
 * OAuth round-trip twice, keeping the branded identity for later retries.
 */
export async function seedOAuthCredentialResolver(
	resolver: ApiKeyResolver,
	provider: string,
	signal?: AbortSignal,
): Promise<ApiKeyResolver> {
	if (!isOAuthCredentialResolver(resolver, provider)) {
		throw new AIError.ConfigurationError(`Untrusted OAuth credential resolver for provider: ${provider}`);
	}
	const seed = (await resolver({ lastChance: false, error: undefined, signal })) || undefined;
	let seedPending = true;
	const seeded: ApiKeyResolver = ctx => {
		if (seedPending && ctx.error === undefined) {
			seedPending = false;
			return seed;
		}
		return resolver(ctx);
	};
	brandOAuthCredentialResolver(seeded, provider);
	return seeded;
}
