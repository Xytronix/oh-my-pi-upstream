/** A fork-only native behavior the TypeScript side relies on. */
export interface NativeCapability {
	/** Manifest id, e.g. `edit-sections`. */
	readonly id: string;
	/** What degrades when the loaded addon lacks it. */
	readonly consequence: string;
	/** Behavioral check for addons without a manifest (fork builds predating it). */
	readonly probe?: (bindings: Record<string, unknown>) => boolean;
}

/** Prefix of the capability manifest linked into fork addons. */
export const CAPABILITY_MAGIC: string;

/** Fork-only native capabilities the TypeScript side expects. */
export const EXPECTED_NATIVE_CAPABILITIES: readonly NativeCapability[];

/** Capability ids in an addon's manifest, or `null` when the bytes carry none. */
export function readCapabilityManifest(bytes: Uint8Array): string[] | null;

/** Capability ids the loaded bindings declare, or `null` without the manifest export. */
export function bindingsCapabilityManifest(bindings: Record<string, unknown>): string[] | null;

/** Expected capabilities `declared` does not cover (probing `bindings` when there is no manifest). */
export function missingNativeCapabilities(
	declared: string[] | null,
	bindings?: Record<string, unknown> | null,
	expected?: readonly NativeCapability[],
): NativeCapability[];

/** One-line warning naming each missing capability and what degrades without it. */
export function formatMissingCapabilities(missing: readonly NativeCapability[], addonPath?: string): string;
