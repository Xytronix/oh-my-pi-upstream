/**
 * Code and repository documentation through the Bifrost gateway.
 *
 * Both are explicit-only: they answer questions about code, not the open web.
 *   DeepWiki  ask_wiki_question(question, repoName) -> { result: "<markdown answer>" }
 *   GrepApp   searchgithub(query, repo, path, language) -> one text block per file:
 *             "Repository: …\nPath: …\nURL: …\nLicense: …\n\nSnippets:\n--- Snippet 1 (Line 165) ---\n<code>"
 *             or "No results found for your query." (also as `{error: "No results found…"}`)
 */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { asRecord, httpUrl, resolveGatewayConfig } from "../../gateway/bifrost-mcp";
import { type SearchResponse, type SearchSource, SearchProviderError } from "../types";
import { clampNumResults } from "../utils";
import { type SearchParams, SearchProvider } from "./base";
import { callGatewayTool } from "./bifrost";

const REPO = "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+";

/** Where a query names its repository, most explicit form first. */
const REPO_PATTERNS = [
	new RegExp(`(?:^|\\s)(?:site:)?(?:https?://)?(?:www\\.)?github\\.com/(${REPO})\\S*`, "i"),
	new RegExp(`(?:^|\\s)repo:(${REPO})(?=\\s|$)`, "i"),
	new RegExp(`^\\s*(${REPO})(?=\\s|$)`),
];

/** The `owner/repo` a query names and the question left once it is removed. */
export function extractRepo(query: string): { repo: string; rest: string } | undefined {
	for (const pattern of REPO_PATTERNS) {
		const match = pattern.exec(query);
		if (!match) continue;
		const rest = `${query.slice(0, match.index)} ${query.slice(match.index + match[0].length)}`;
		return { repo: match[1].replace(/\.git$/i, ""), rest: rest.replace(/\s+/g, " ").trim() };
	}
	return undefined;
}

/** Text of an upstream error the gateway returned as a successful value. */
function gatewayErrorText(value: unknown): string | undefined {
	const error = asRecord(value)?.error;
	return typeof error === "string" ? error : undefined;
}

// --------------------------------------------------------------------------
// DeepWiki: a prose answer about one repository
// --------------------------------------------------------------------------

const DEEPWIKI_OVERVIEW_QUESTION =
	"Give an overview of this repository: its purpose, architecture and main components.";

export function normalizeDeepWikiAnswer(value: unknown, repo: string): SearchResponse {
	const error = gatewayErrorText(value);
	const answer = typeof value === "string" ? value : asRecord(value)?.result;
	if (error !== undefined || typeof answer !== "string" || !answer.trim() || /^error\b/i.test(answer.trim())) {
		const detail = (error ?? (typeof answer === "string" ? answer : JSON.stringify(value)) ?? "").slice(0, 300);
		throw new SearchProviderError("deepwiki", `deepwiki: no answer for ${repo}: ${detail}`.trim(), 502);
	}
	return {
		provider: "deepwiki",
		answer: answer.trim(),
		sources: [{ title: `${repo} on GitHub`, url: `https://github.com/${repo}` }],
		authMode: "bifrost-gateway",
	};
}

export async function searchDeepWiki(params: SearchParams): Promise<SearchResponse> {
	const target = extractRepo(params.query);
	if (!target) {
		throw new SearchProviderError(
			"deepwiki",
			"deepwiki needs a GitHub repository: put site:github.com/owner/repo, repo:owner/repo or a leading owner/repo in the query.",
			400,
		);
	}
	const value = await callGatewayTool(
		"deepwiki",
		{
			server: "DeepWiki",
			tool: "ask_wiki_question",
			args: { question: target.rest || DEEPWIKI_OVERVIEW_QUESTION, repoName: target.repo },
		},
		params,
	);
	return normalizeDeepWikiAnswer(value, target.repo);
}

/** Explicit-only: answers questions about a named repository, never an open-web query. */
export class DeepWikiProvider extends SearchProvider {
	readonly id = "deepwiki";
	readonly label = "DeepWiki";

	isAvailable(_authStorage: AuthStorage): boolean {
		return false;
	}

	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return resolveGatewayConfig() !== null;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchDeepWiki(params);
	}
}

// --------------------------------------------------------------------------
// grep.app: literal code search over public GitHub repositories
// --------------------------------------------------------------------------

const GREPAPP_DEFAULT_RESULTS = 10;
const GREPAPP_MAX_RESULTS = 20;
const GREPAPP_SNIPPET_CHARS = 4_000;

/** grep.app's language facet names for the spellings a `lang:` directive usually carries. */
const GREPAPP_LANGUAGES: Record<string, string> = {
	bash: "Shell",
	c: "C",
	"c#": "C#",
	"c++": "C++",
	cpp: "C++",
	cs: "C#",
	csharp: "C#",
	css: "CSS",
	dart: "Dart",
	go: "Go",
	golang: "Go",
	html: "HTML",
	java: "Java",
	javascript: "JavaScript",
	js: "JavaScript",
	json: "JSON",
	jsx: "JSX",
	kotlin: "Kotlin",
	kt: "Kotlin",
	lua: "Lua",
	markdown: "Markdown",
	md: "Markdown",
	php: "PHP",
	py: "Python",
	python: "Python",
	rb: "Ruby",
	ruby: "Ruby",
	rs: "Rust",
	rust: "Rust",
	scala: "Scala",
	sh: "Shell",
	shell: "Shell",
	sql: "SQL",
	swift: "Swift",
	ts: "TypeScript",
	tsx: "TSX",
	typescript: "TypeScript",
	yaml: "YAML",
	yml: "YAML",
	zig: "Zig",
};

const GREPAPP_DIRECTIVE = /(?:^|\s)(repo|path|lang|language|site):(\S+)/gi;

export interface GrepAppRequest {
	query: string;
	repo?: string;
	path?: string;
	language?: string[];
}

/** Split `repo:`, `path:`, `lang:`/`language:` and `site:github.com/owner/repo` off the literal code pattern. */
export function parseGrepAppQuery(raw: string): GrepAppRequest {
	const request: GrepAppRequest = { query: "" };
	const languages: string[] = [];
	const pattern = raw.replace(GREPAPP_DIRECTIVE, (whole, name: string, value: string) => {
		switch (name.toLowerCase()) {
			case "repo":
				request.repo = value;
				return "";
			case "path":
				request.path = value;
				return "";
			case "lang":
			case "language":
				languages.push(GREPAPP_LANGUAGES[value.toLowerCase()] ?? value);
				return "";
			default: {
				const repo = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)/i.exec(value)?.[1];
				if (!repo) return whole;
				request.repo = repo;
				return "";
			}
		}
	});
	const trimmed = pattern.trim();
	// grep.app matches literally, so quotes around the whole pattern would be searched for too.
	request.query = /^"[^"]+"$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed;
	if (languages.length > 0) request.language = languages;
	return request;
}

/** One source per file block; snippet headers become `Line N:` labels above their code. */
export function normalizeGrepAppHits(value: unknown, limit: number): SearchResponse {
	const error = gatewayErrorText(value);
	const text = typeof value === "string" ? value : undefined;
	const noResults = /^no results found/i;
	if (noResults.test(error ?? text ?? "")) {
		return { provider: "grepapp", sources: [], authMode: "bifrost-gateway" };
	}
	if (text === undefined) {
		const detail = (error ?? JSON.stringify(value) ?? "").slice(0, 300);
		throw new SearchProviderError("grepapp", `grepapp: ${detail}`, 502);
	}
	const sources: SearchSource[] = [];
	for (const block of text.split(/^Repository: /m).slice(1)) {
		const [head = "", snippets = ""] = block.split(/^Snippets:\s*$/m);
		const repo = head.split("\n", 1)[0]?.trim();
		const path = /^Path: (.+)$/m.exec(head)?.[1]?.trim();
		const url = httpUrl(/^URL: (\S+)/m.exec(head)?.[1]);
		if (!url) continue;
		const code = snippets
			.replace(/^--- Snippet \d+ \(Line (\d+)\) ---$/gm, "Line $1:")
			.replace(/\n{3,}/g, "\n\n")
			.trim();
		sources.push({
			title: repo && path ? `${repo}/${path}` : url,
			url,
			snippet: code ? code.slice(0, GREPAPP_SNIPPET_CHARS) : undefined,
		});
		if (sources.length >= limit) break;
	}
	return { provider: "grepapp", sources, authMode: "bifrost-gateway" };
}

export async function searchGrepApp(params: SearchParams): Promise<SearchResponse> {
	const request = parseGrepAppQuery(params.query);
	if (!request.query) {
		throw new SearchProviderError(
			"grepapp",
			"grepapp needs a literal code pattern besides its repo:, path: and lang: filters.",
			400,
		);
	}
	const limit = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, GREPAPP_DEFAULT_RESULTS, GREPAPP_MAX_RESULTS),
	);
	const value = await callGatewayTool(
		"grepapp",
		{ server: "GrepApp", tool: "searchgithub", args: { ...request } },
		params,
	);
	return normalizeGrepAppHits(value, limit);
}

/** Explicit-only: the query is a code pattern, not keywords. */
export class GrepAppProvider extends SearchProvider {
	readonly id = "grepapp";
	readonly label = "grep.app";

	isAvailable(_authStorage: AuthStorage): boolean {
		return false;
	}

	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return resolveGatewayConfig() !== null;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchGrepApp(params);
	}
}
