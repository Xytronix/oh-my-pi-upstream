// Side-effect import: loads the addon once, through the same loader module instance.
import "./index.js";
import { nativeAddonStatus } from "./loader-state.js";

let capabilityWarningTaken = false;

/** The loaded addon's identity and fork capabilities; see `provenance.d.ts`. */
export function nativeAddonProvenance() {
	return nativeAddonStatus();
}

/** The missing-capability warning, the first time only; see `provenance.d.ts`. */
export function takeNativeCapabilityWarning(addon = nativeAddonStatus()) {
	const warning = addon?.capabilityWarning;
	if (!warning || capabilityWarningTaken) return null;
	capabilityWarningTaken = true;
	return warning;
}
