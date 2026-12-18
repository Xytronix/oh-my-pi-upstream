import type { NativeAddonStatus } from "./loader-state.js";

export type { NativeAddonStatus };

/**
 * The loaded addon's identity: path, release stamp, and the fork capabilities
 * it declares or lacks (`capabilityWarning` names the missing ones and what
 * degrades). Loads the addon on import; `null` only if loading failed.
 */
export declare function nativeAddonProvenance(): NativeAddonStatus | null;

/**
 * The loaded addon's missing-capability warning, returned once per process:
 * whoever surfaces it first (CLI startup, or the first feature that degrades)
 * takes it, and every later call returns `null`. `addon` is injectable for tests.
 */
export declare function takeNativeCapabilityWarning(addon?: NativeAddonStatus | null): string | null;
