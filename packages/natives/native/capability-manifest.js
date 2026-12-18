/**
 * Fork native capabilities: which fork-only native behaviors the TypeScript
 * side relies on, and how to tell whether an addon implements them.
 *
 * A fork addon and the upstream npm prebuilt of the same release carry the
 * same `PI_NATIVES_VERSION_STAMP`, so the release stamp cannot tell them
 * apart. Fork addons therefore link a capability manifest
 * (`PI_NATIVES_CAPABILITIES:<id>,<id>\0`, `crates/natives/src/lib.rs`) that the
 * loader reads through `__piNativesCapabilities()` and build tooling reads from
 * the raw `.node` bytes. An addon without the manifest is an upstream build;
 * for fork addons that predate the manifest, a capability may carry a cheap
 * behavioral probe that runs only when the manifest is absent.
 *
 * Pure: imports nothing that loads the addon, so build scripts can use it.
 */

/** Prefix of the capability manifest linked into fork addons. */
export const CAPABILITY_MAGIC = "PI_NATIVES_CAPABILITIES:";

/** Capability ids are lowercase kebab words; anything else means the bytes are not a manifest. */
const CAPABILITY_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Fork-only native capabilities the TypeScript side expects, each with what
 * degrades without it. Keep in step with `CAPABILITY_MANIFEST` in
 * `crates/natives/src/lib.rs`.
 * @type {readonly import("./capability-manifest").NativeCapability[]}
 */
export const EXPECTED_NATIVE_CAPABILITIES = Object.freeze([
	Object.freeze({
		id: "edit-sections",
		consequence: "per-file edit gating degrades to whole-call gating",
		// `editInspect(...).sections` landed in the fork (8e7af826a2) before the manifest existed.
		probe: bindings => {
			if (typeof bindings.editInspect !== "function") return false;
			return Array.isArray(bindings.editInspect("hashline", '{"input":""}')?.sections);
		},
	}),
]);

/**
 * Capability ids in an addon's capability manifest, or `null` when the bytes
 * carry no manifest (an upstream build, or a fork build predating it).
 * @param {Uint8Array} bytes
 * @returns {string[] | null}
 */
export function readCapabilityManifest(bytes) {
	const haystack = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const magic = Buffer.from(CAPABILITY_MAGIC, "utf8");
	for (let at = haystack.indexOf(magic); at !== -1; at = haystack.indexOf(magic, at + 1)) {
		const start = at + magic.length;
		const end = haystack.indexOf(0, start);
		if (end === -1) return null;
		const ids = parseCapabilityList(haystack.toString("utf8", start, end));
		if (ids) return ids;
	}
	return null;
}

/**
 * @param {string} text
 * @returns {string[] | null}
 */
function parseCapabilityList(text) {
	if (text.length === 0) return [];
	const ids = text.split(",");
	return ids.every(id => CAPABILITY_ID_RE.test(id)) ? ids : null;
}

/**
 * Capability ids the loaded bindings declare through `__piNativesCapabilities`,
 * or `null` for an addon without the manifest export.
 * @param {Record<string, unknown>} bindings
 * @returns {string[] | null}
 */
export function bindingsCapabilityManifest(bindings) {
	const report = bindings.__piNativesCapabilities;
	if (typeof report !== "function") return null;
	try {
		const ids = report();
		return Array.isArray(ids) ? ids.filter(id => typeof id === "string") : null;
	} catch {
		return null;
	}
}

/**
 * Expected capabilities `declared` (a manifest, or `null` without one) does not
 * cover. Without a manifest a capability counts as present only when its probe
 * passes against `bindings`; a capability without a probe counts as missing.
 * @param {string[] | null} declared
 * @param {Record<string, unknown> | null} [bindings]
 * @param {readonly import("./capability-manifest").NativeCapability[]} [expected]
 * @returns {import("./capability-manifest").NativeCapability[]}
 */
export function missingNativeCapabilities(declared, bindings = null, expected = EXPECTED_NATIVE_CAPABILITIES) {
	return expected.filter(capability => {
		if (declared) return !declared.includes(capability.id);
		if (!bindings || !capability.probe) return true;
		try {
			return !capability.probe(bindings);
		} catch {
			return true;
		}
	});
}

/**
 * One-line warning naming each missing capability and what degrades without it.
 * @param {readonly import("./capability-manifest").NativeCapability[]} missing
 * @param {string} [addonPath]
 * @returns {string}
 */
export function formatMissingCapabilities(missing, addonPath) {
	const ids = missing.map(capability => capability.id).join(", ");
	const consequences = missing.map(capability => `${capability.id}: ${capability.consequence}`).join("; ");
	const addon = addonPath ? `native addon ${addonPath}` : "native addon";
	return (
		`${addon} lacks fork capabilities [${ids}] (an upstream npm prebuilt, or a fork build older than these features): ` +
		`${consequences}. Rebuild the fork natives (\`bun run build:native\`, or the farm bazel-natives build).`
	);
}
