import { replaceTabs } from "../../utils/text-width";
import { sanitizeText } from "@oh-my-pi/pi-utils";

/** Strip ANSI/C0/C1/malformed unicode, then expand tabs. Call before theming. */
export function sanitizeDisplayText(text: string): string {
	return replaceTabs(sanitizeText(text));
}

/** Collapse newlines to spaces so a hostile title cannot inject extra TUI rows (no trimming). */
export function sanitizeDisplaySingleLine(text: string): string {
	return sanitizeDisplayText(text).replace(/[\r\n]+/g, " ");
}

/** Collapse newlines so a hostile title cannot inject extra TUI rows. */
export function sanitizeDisplayLine(text: string): string {
	return sanitizeDisplaySingleLine(text).trim();
}

/**
 * One untrusted label or title on one row (task labels, session titles, peer names).
 * Complete escape sequences are removed first, so no SGR/OSC fragment survives as color
 * or as visible text; every remaining control, format or whitespace run (tab, BEL,
 * newline, zero-width) then reads as a single space, so words never join or spread.
 */
export function sanitizeDisplayLabel(text: string): string {
	const wellFormed = text.toWellFormed();
	const source = wellFormed === text ? text : wellFormed.replaceAll("\ufffd", "");
	return Bun.stripANSI(source)
		.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
		.trim();
}

/** Like {@link sanitizeDisplayText}, dropping empty results. */
export function sanitizeDisplayField(text: string | undefined | null): string | undefined {
	if (typeof text !== "string" || text.length === 0) return undefined;
	const cleaned = sanitizeDisplayText(text);
	return cleaned.length > 0 ? cleaned : undefined;
}

/** Like {@link sanitizeDisplayLine}, dropping empty results. */
export function sanitizeDisplayLineField(text: string | undefined | null): string | undefined {
	if (typeof text !== "string" || text.length === 0) return undefined;
	const cleaned = sanitizeDisplayLine(text);
	return cleaned.length > 0 ? cleaned : undefined;
}
