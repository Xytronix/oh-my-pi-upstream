import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema, validateToolArguments } from "@oh-my-pi/pi-ai";
import { isRecord, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { toolCommandHelp } from "../tools/tool-commands";
import { createMCPToolName } from "../mcp/tool-bridge";
import queryPrompt from "../prompts/system/tool-discovery-query.md" with { type: "text" };
import codeModePrompt from "../prompts/system/tool-preflight-codemode.md" with { type: "text" };
import { stateDigest } from "./cache";
import { redactDecisionText } from "./redact";
import { readTrustedGlobalSetting, resolveFeatureConfig, resolvePrivacyMode } from "./resolve";
import { TOOL_PREFLIGHT_POLICY } from "./policy";
import type { SkillTaskContext } from "./skill-task-context";
import type { ToolContract, ToolPreflightSource } from "./tool-preflight";

export interface CodeModeSource {
	server: string;
	revision: string;
	status: "ready" | "unsupported_schema" | "unavailable";
	list?: AgentTool;
	read?: AgentTool;
	executeName: string;
	interfaceNames: string[];
	transportDocs?: () => string;
}
export interface CodeModeAccounting {
	status: "known" | "unknown";
	provider?: "typesafe";
	requestedModel?: string;
	actualModel?: string;
	inputTokens?: number;
	outputTokens?: number;
	estimatedCostUsd?: number;
}
export interface CodeModePreparation {
	contracts: ToolContract[];
	selected: string[];
	diagnostic: string;
	accounting?: CodeModeAccounting;
}
function property(tool: AgentTool | undefined, name: string, type: string): boolean {
	const schema = tool && toolWireSchema(tool);
	const properties = schema?.properties;
	const value = isRecord(properties) && isRecord(properties[name]) ? properties[name] : undefined;
	return value?.type === type;
}
export function snapshotCodeModeSources(source: ToolPreflightSource, settings?: Settings): CodeModeSource[] {
	if (!settings) return [];
	const configured = readTrustedGlobalSetting(settings, "decision.tools.codeModeServers");
	if (!Array.isArray(configured)) return [];
	const servers = [
		...new Set(
			configured.filter(
				(server): server is string => typeof server === "string" && server.length > 0 && server.length <= 128,
			),
		),
	].slice(0, 2);
	const enabled = new Set(source.enabledNames);
	return servers.map(server => {
		const names = ["listToolFiles", "readToolFile", "executeToolCode"].map(name => createMCPToolName(server, name));
		const tools = names.map(name => (enabled.has(name) ? source.getTool(name) : undefined));
		const [list, read, execute] = tools;
		const ready =
			property(list, "query", "string") &&
			property(list, "limit", "integer") &&
			property(read, "fileNames", "array") &&
			property(execute, "code", "string");
		const revision = stateDigest(tools.map((tool, index) => [names[index], tool && toolWireSchema(tool)]));
		return {
			server,
			revision,
			status: tools.every(Boolean) ? (ready ? "ready" : "unsupported_schema") : "unavailable",
			list,
			read,
			executeName: names[2],
			interfaceNames: names,
			transportDocs: source.toolCommands?.mountedNames.has(names[2])
				? () => toolCommandHelp(source.toolCommands!, names[2])
				: undefined,
		};
	});
}
function discoveryAllowed(settings: Settings, mode: string): boolean {
	const config = resolveFeatureConfig(settings, "tools");
	const disabled = readTrustedGlobalSetting(settings, "disabledProviders");
	return (
		config.mode === mode &&
		config.backendId === "typesafe" &&
		resolvePrivacyMode(settings) === "full-context" &&
		!(Array.isArray(disabled) && disabled.includes("typesafe"))
	);
}
const CONCRETE_JEV_MODEL = /^jev-\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const DISCOVERY_ACCOUNTING_PREFIX = "# Decision accounting: ";
interface DiscoveryCall {
	text: string;
	accounting: CodeModeAccounting;
}
function unknownAccounting(): CodeModeAccounting {
	return { status: "unknown" };
}
function parseAccounting(text: string): CodeModeAccounting {
	const lines = text.split(/\r?\n/u).filter(line => line.startsWith(DISCOVERY_ACCOUNTING_PREFIX));
	if (lines.length !== 1) return unknownAccounting();
	try {
		const value: unknown = JSON.parse(lines[0].slice(DISCOVERY_ACCOUNTING_PREFIX.length));
		if (!isRecord(value)) return unknownAccounting();
		const requestedModel = value.requestedModel;
		const actualModel = value.actualModel;
		const inputTokens = value.inputTokens;
		const outputTokens = value.outputTokens;
		const estimatedCostUsd = value.estimatedCostUsd;
		if (
			value.version !== 1 ||
			value.provider !== "typesafe" ||
			typeof requestedModel !== "string" ||
			(requestedModel !== "jev-latest" && requestedModel !== "jev-preview" && requestedModel !== actualModel) ||
			typeof actualModel !== "string" ||
			!CONCRETE_JEV_MODEL.test(actualModel) ||
			typeof inputTokens !== "number" ||
			!Number.isFinite(inputTokens) ||
			inputTokens < 0 ||
			typeof outputTokens !== "number" ||
			!Number.isFinite(outputTokens) ||
			outputTokens < 0 ||
			typeof estimatedCostUsd !== "number" ||
			!Number.isFinite(estimatedCostUsd) ||
			estimatedCostUsd < 0
		)
			return unknownAccounting();
		return {
			status: "known",
			provider: "typesafe",
			requestedModel,
			actualModel,
			inputTokens,
			outputTokens,
			estimatedCostUsd,
		};
	} catch {
		return unknownAccounting();
	}
}
async function callDiscovery(
	tool: AgentTool,
	args: Record<string, unknown>,
	signal: AbortSignal,
): Promise<DiscoveryCall> {
	const id = crypto.randomUUID();
	const validated = validateToolArguments(tool, { type: "toolCall", id, name: tool.name, arguments: args });
	const result = await untilAborted(signal, () => tool.execute(id, validated, signal));
	if (result.isError) throw new Error("discovery rejected");
	let text = "";
	for (const part of result.content) {
		if (part.type !== "text") throw new Error("non-text discovery response");
		if (Buffer.byteLength(text) + Buffer.byteLength(part.text) > 128 * 1024)
			throw new Error("discovery response budget");
		text += part.text + "\n";
	}
	return { text, accounting: parseAccounting(text) };
}
export async function prepareCodeModeContracts(
	source: CodeModeSource,
	query: string,
	settings: Settings,
	signal: AbortSignal,
	isCurrent: () => boolean,
	context?: SkillTaskContext,
): Promise<CodeModePreparation> {
	let accounting: CodeModeAccounting | undefined;
	const empty = (reason: string, remoteAccounting = accounting): CodeModePreparation => ({
		contracts: [],
		selected: [],
		diagnostic: `${source.server}:${reason}`,
		...(remoteAccounting ? { accounting: remoteAccounting } : {}),
	});
	const mode = resolveFeatureConfig(settings, "tools").mode;
	if (source.status !== "ready") return empty(source.status);
	if (
		!source.list ||
		!source.read ||
		signal.aborted ||
		!isCurrent() ||
		!discoveryAllowed(settings, mode) ||
		mode === "shadow"
	)
		return empty("disabled");
	const rendered = context ? prompt.render(queryPrompt, { query, messages: context.messages }) : query;
	const request = redactDecisionText(rendered);
	if (Array.from(request).length > 2048) return empty("query_budget");
	try {
		const listingResult = await callDiscovery(source.list, { query: request, limit: 8 }, signal);
		accounting = listingResult.accounting;
		const listing = listingResult.text;
		if (signal.aborted || !isCurrent() || !discoveryAllowed(settings, mode))
			return empty(signal.aborted ? "cancelled_or_deadline" : "stale");
		const header =
			/^# Discovery: Jev ranked shortlist, not exhaustive\. requested=(\S+) actual=(\S+) catalogue=([a-f0-9]{64})$/m.exec(
				listing,
			);
		if (
			!header ||
			!CONCRETE_JEV_MODEL.test(header[2]) ||
			(header[1] !== "jev-latest" && header[1] !== "jev-preview" && header[1] !== header[2])
		)
			return empty("unranked");
		const paths: string[] = [];
		const seen = new Set<string>();
		const rows =
			/^((?:servers)\/([A-Za-z0-9_-]+)\/([A-Za-z_][A-Za-z0-9_]*)\.pyi)\s+# relevance=(0(?:\.\d+)?|1(?:\.0+)?);\s+tool=([A-Za-z0-9_-]+)\.([A-Za-z_][A-Za-z0-9_]*)$/gm;
		for (const match of listing.matchAll(rows)) {
			const relevance = Number(match[4]);
			if (
				relevance < TOOL_PREFLIGHT_POLICY.relevance ||
				match[2] !== match[5] ||
				match[3] !== match[6] ||
				seen.has(match[1])
			)
				continue;
			seen.add(match[1]);
			paths.push(match[1]);
		}
		if (paths.length > 8) return empty("invalid_paths");
		if (!paths.length) return empty("empty_shortlist");
		if (mode !== "automatic")
			return { contracts: [], selected: paths, diagnostic: `${source.server}:suggest`, accounting };
		const stubsResult = await callDiscovery(source.read, { fileNames: paths }, signal);
		const stubs = stubsResult.text;
		if (signal.aborted || !isCurrent() || !discoveryAllowed(settings, mode))
			return empty(signal.aborted ? "cancelled_or_deadline" : "stale");
		const declared = new Set([...stubs.matchAll(/^def ([A-Za-z_][A-Za-z0-9_]*)\(/gm)].map(match => match[1]));
		if (!paths.every(path => declared.has(path.split("/").at(-1)!.slice(0, -4)))) return empty("invalid_stubs");
		const body = prompt.render(codeModePrompt, {
			server: source.server,
			executeTool: source.executeName,
			stubs,
			transport: source.transportDocs?.(),
		});
		if (Buffer.byteLength(body) > 16 * 1024) return empty("contract_budget");
		const id = `code-mode:${source.server}`;
		return {
			contracts: [
				{ id, source: "code-mode", revision: stateDigest([source.revision, header[3], paths, stubs]), body },
			],
			selected: paths,
			diagnostic: `${source.server}:ranked`,
			accounting,
		};
	} catch {
		return empty(signal.aborted ? "cancelled_or_deadline" : "discovery_failed", accounting ?? unknownAccounting());
	}
}
