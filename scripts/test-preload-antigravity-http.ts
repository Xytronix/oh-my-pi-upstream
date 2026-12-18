/** Prevent update lookups reaching Google during tests. */
import { type AntigravityRequestInit, setAntigravityFetchForTesting } from "@oh-my-pi/pi-catalog/wire/antigravity-http";

setAntigravityFetchForTesting((input, init) =>
	(init as AntigravityRequestInit | undefined)?.client === "updater"
		? Promise.resolve(new Response("update manifests are not fetched in tests", { status: 503 }))
		: globalThis.fetch(input, init),
);
