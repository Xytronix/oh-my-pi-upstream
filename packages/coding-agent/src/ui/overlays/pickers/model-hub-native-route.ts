/**
 * The /models hub's native Judge route forms: Ctrl+R declares an existing
 * model's native protocol and endpoint root, Ctrl+N declares a new native
 * Judge model step by step (namespace, id, protocol, root, wire ids,
 * credential). Each step is one field, a list of choices or a line of text;
 * {@link ModelHubState} drives the steps and saves, the views draw the open
 * field from these shapes.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import {
	catalogJudgmentApis,
	isJudgmentApi,
	JUDGMENT_API_PATHS,
	JUDGMENT_PROTOCOLS,
	type JudgmentApi,
	judgmentProtocol,
	type NativeJudgeRootDefault,
	type NativeJudgeRouteDraft,
	nativeJudgeForeignHost,
} from "@oh-my-pi/pi-ai/judgment/native";
import type { ModelBrowserItem } from "../../../modes/view-model/overlays/model-browser";
import { sanitizeDisplayWarning } from "../../../utils/render-utils";
import { maskSecret } from "../../forms/models";
import type { LineState } from "../settings/line-edit";

/** One choice of a select step. */
export interface NativeChoice {
	readonly value: string;
	readonly label: string;
	readonly description: string;
}

/** The open step's field: a list of choices or one line of text. */
export type NativeRouteField =
	| {
			readonly kind: "select";
			readonly label: string;
			readonly description: string;
			readonly items: readonly NativeChoice[];
			index: number;
			error?: string;
	  }
	| {
			readonly kind: "text";
			readonly label: string;
			readonly description: string;
			line: LineState;
			/** Shown as bullets. */
			readonly secret: boolean;
			/** Submitting blank text shows "A value is required." */
			readonly required: boolean;
			error?: string;
	  };

/** A route test in flight, then its outcome as one status line. */
export interface NativeRouteTestState {
	readonly controller: AbortController;
	result?: { ok: boolean; message: string };
}

export type NativeJudgeCreateStep =
	| "provider"
	| "id"
	| "protocol"
	| "baseUrl"
	| "requestModelId"
	| "expectedResponseModelId"
	| "token"
	| "accountId";

/** The Judge role or fallback slot a Ctrl+N declaration returns to, for its separate explicit assignment. */
export type NativeJudgeCreateTarget =
	| { kind: "role"; role: string }
	| { kind: "fallback"; role: string; index: number | null };

/** Ctrl+R: an existing model's protocol, then its endpoint root. */
export interface NativeRouteEditEditor {
	readonly kind: "edit";
	readonly item: ModelBrowserItem;
	api?: JudgmentApi;
	field: NativeRouteField;
	/** Hosts the provider's credentials already go to, for the endpoint step's foreign-host warning. */
	hosts?: readonly string[];
	test?: NativeRouteTestState;
}

/** Ctrl+N: a new native Judge model, one draft field per step. */
export interface NativeJudgeCreateEditor {
	readonly kind: "create";
	readonly target: NativeJudgeCreateTarget;
	readonly draft: Partial<NativeJudgeRouteDraft>;
	step: NativeJudgeCreateStep;
	api?: JudgmentApi;
	field: NativeRouteField;
	/** Hosts the provider's credentials already go to, for the endpoint step's foreign-host warning. */
	hosts?: readonly string[];
	token?: string;
	accountId?: string;
	/** The created model once its metadata saved (a credential failure keeps the form open to retry). */
	saved?: Model;
	/** Metadata persisted but could not be reloaded: the form only closes. */
	metadataSaved?: boolean;
	test?: NativeRouteTestState;
}

export type NativeRouteEditor = NativeRouteEditEditor | NativeJudgeCreateEditor;

/** Every native protocol as a choice: its API, the path it appends, and Workers AI's credential needs. */
export const NATIVE_PROTOCOL_CHOICES: readonly NativeChoice[] = JUDGMENT_PROTOCOLS.map(protocol => ({
	value: protocol.api,
	label: protocol.label,
	description: `${protocol.api} · POST <base URL>${protocol.path}${
		protocol.api === "workers-ai-systemone" ? " · Cloudflare API token and account ID required" : ""
	}`,
}));

/** The protocol to preselect: the model's own judgment API, else the provider's only catalog judgment API. */
export function preselectedJudgmentApi(provider: string, model?: Model): JudgmentApi | undefined {
	if (model && isJudgmentApi(model.api)) return model.api;
	const apis = catalogJudgmentApis(provider);
	return apis.length === 1 ? apis[0] : undefined;
}

/**
 * Base URL field text: what the protocol appends, where the prefilled root came from, and the protocol's help.
 * The help names the protocol's public host, so it is shown only where that host can be right: the provider the
 * catalog seeds with this protocol, or one with no known hosts yet. Elsewhere (a gateway) following it would
 * send this provider's credentials to another provider's API.
 */
export function nativeRootDescription(
	api: JudgmentApi,
	provider: string,
	root: NativeJudgeRootDefault | undefined,
	hosts: readonly string[],
): string {
	const protocol = judgmentProtocol(api);
	const name = sanitizeDisplayWarning(provider);
	let description = `${protocol.label} appends ${protocol.path}. Enter an explicit absolute HTTP(S) root, not the full operation URL; chat endpoints are not converted.`;
	if (root) {
		const from = root.from ? ` (${sanitizeDisplayWarning(`${root.from.provider}/${root.from.id}`)})` : "";
		const source =
			root.source === "model"
				? "the model's current route"
				: root.source === "catalog"
					? `the catalog's ${protocol.label} root for ${name}`
					: root.source === "route"
						? `${name}'s existing ${protocol.label} route${from}`
						: `${name}'s chat endpoint${from}`;
		description += ` Prefilled from ${source}; Enter accepts it.`;
	}
	if (!protocol.rootHelp) return description;
	if (hosts.length === 0 || catalogJudgmentApis(provider).includes(api)) return `${description} ${protocol.rootHelp}`;
	return `${description} Requests carry ${name}'s credentials, so enter ${name}'s own ${protocol.label} root, not another provider's public API.`;
}

/** The protocol step's field, `current` preselected. */
export function protocolField(label: string, description: string, current: string | undefined): NativeRouteField {
	return {
		kind: "select",
		label,
		description,
		items: NATIVE_PROTOCOL_CHOICES,
		index: Math.max(
			0,
			NATIVE_PROTOCOL_CHOICES.findIndex(choice => choice.value === current),
		),
	};
}

/** A text step's field, its caret after `initial`. */
export function textField(
	label: string,
	description: string,
	options: { initial?: string; secret?: boolean; required?: boolean } = {},
): NativeRouteField {
	const text = options.initial ?? "";
	return {
		kind: "text",
		label,
		description,
		line: { text, cursor: text.length },
		secret: options.secret === true,
		required: options.required === true,
	};
}

/** The text a text field shows (bullets for a secret) and its caret in that text. */
export function shownLine(field: Extract<NativeRouteField, { kind: "text" }>): LineState {
	if (!field.secret) return field.line;
	const { text, cursor } = field.line;
	return { text: maskSecret(text), cursor: Array.from(text.slice(0, cursor)).length };
}

/** The open form's title. */
export function nativeEditorHead(editor: NativeRouteEditor): string {
	return editor.kind === "create" ? "Add native Judge model · Global" : "Judge native route · Global";
}

/** What Enter does in the open step. */
export function nativeEditorSubmitLabel(editor: NativeRouteEditor): string {
	if (editor.kind === "create") {
		if (editor.saved) return "Retry credentials";
		return editor.step === "token" || editor.step === "accountId" ? "Save model" : "Continue";
	}
	return editor.field.kind === "text" ? "Save route" : "Continue";
}

/**
 * The endpoint step's request preview (`POST <root><path>`), and a warning when the typed root sends the
 * provider's credentials to a host its other routes never use. Undefined outside the endpoint step.
 */
export function nativeRequestPreview(editor: NativeRouteEditor): { request: string; warning?: string } | undefined {
	const field = editor.field;
	if (!editor.api || field.kind !== "text" || (editor.kind === "create" && editor.step !== "baseUrl"))
		return undefined;
	const root = field.line.text.trim().replace(/\/+$/, "");
	const model =
		editor.kind === "edit"
			? (editor.item.model.requestModelId ?? editor.item.id)
			: (editor.draft.requestModelId ?? editor.draft.id ?? "<model>");
	const path = JUDGMENT_API_PATHS[editor.api].replace("{model}", model);
	const provider = editor.kind === "edit" ? editor.item.model.provider : (editor.draft.provider ?? "");
	const hosts = editor.hosts ?? [];
	const foreign = root ? nativeJudgeForeignHost(root, hosts) : undefined;
	const request = sanitizeDisplayWarning(`POST ${root || "<base URL>"}${path}`);
	if (!foreign) return { request };
	return {
		request,
		warning: sanitizeDisplayWarning(
			`Sends ${provider}'s credentials to ${foreign}; ${provider}'s other routes use ${hosts.slice(0, 3).join(", ")}.`,
		),
	};
}
