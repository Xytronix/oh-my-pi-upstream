import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	$which,
	isEnoent,
	isRecord,
	logger,
	normalizePathForComparison,
	pathIsWithin,
	pathIsWithinLexical,
	WhichCachePolicy,
	type WhichOptions,
} from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { getConfigDirPaths } from "../config";
import { type ClaudePluginRoot, getProjectDiscoveryCeilings } from "../discovery/helpers";
import {
	type ConfigFileAdapter,
	type ConfigFileSource,
	configFileSources,
	readConfigFile,
} from "../utils/config-file-sources";
import { BiomeClient } from "./clients/biome-client";
import { SwiftLintClient } from "./clients/swiftlint-client";
import DEFAULTS from "./defaults.json" with { type: "json" };
import type { ServerConfig } from "./types";

export interface LspConfig {
	servers: Record<string, ServerConfig>;
	/** Idle timeout in milliseconds. If set, LSP clients will be shutdown after this period of inactivity. Disabled by default. */
	idleTimeoutMs?: number;
	/**
	 * Servers whose root markers are not in the session cwd itself. Inside the cwd (a monorepo
	 * package whose `package.json` or `go.mod` sits in a subdirectory, a marker created after the
	 * config loaded, or one above a cwd that is a project subdirectory), each joins `servers` the
	 * first time a file is looked up whose nearest ancestor holds one of its markers. Files outside
	 * the cwd get the servers their nearest marker directory has markers for, resolved from PATH only:
	 * a project the agent merely touches is not trusted to supply binaries the way the session cwd is.
	 */
	nested?: NestedServers;
	/** Servers a project marker called for whose binary does not resolve, with the command looked up. */
	unresolved?: Record<string, ServerConfig>;
	/** Source policy this config was loaded under; nested servers resolve with it. */
	policy?: LspSourcePolicy;
}

/** Servers with no root marker in the session cwd; see {@link LspConfig.nested}. */
interface NestedServers {
	cwd: string;
	/** Not yet activated by a file inside `cwd`; activation moves each into {@link LspConfig.servers}. */
	servers: Record<string, ServerConfig>;
	/** Every nested server, resolved per project for files outside `cwd`. */
	candidates: Readonly<Record<string, ServerConfig>>;
	/** Files that triggered nested activation inside `cwd`, replayed on config refresh. */
	activationFiles: Set<string>;
	/** Servers of each marker directory outside `cwd`, built on its first lookup. */
	external: Map<string, ProjectServers>;
}

/** The nested servers a project outside the session cwd has a root marker for, split by whether the binary resolves. */
interface ProjectServers {
	servers: Record<string, ServerConfig>;
	unresolved: Record<string, ServerConfig>;
	/** Candidates whose markers the directory held when this was built; another one's marker appeared since. */
	considered: ReadonlySet<string>;
}

// =============================================================================
// Default Server Configuration Loading
// =============================================================================

const PID_TOKEN = "$PID";

interface RawServerConfig extends Partial<ServerConfig> {
	extensionToLanguage?: unknown;
	initializationOptions?: unknown;
}

interface NormalizedConfig {
	servers: Record<string, RawServerConfig>;
	idleTimeoutMs?: number;
}

/** Parse a config file as YAML (`.yaml`/`.yml`) or JSON. */
export function parseConfigContent(content: string, filePath: string): unknown {
	const extension = path.extname(filePath).toLowerCase();
	if (extension === ".yaml" || extension === ".yml") {
		return YAML.parse(content) as unknown;
	}
	return JSON.parse(content) as unknown;
}

function normalizeConfig(value: unknown): NormalizedConfig | null {
	if (!isRecord(value)) return null;

	const idleTimeoutMs = typeof value.idleTimeoutMs === "number" ? value.idleTimeoutMs : undefined;
	const rawServers = value.servers;

	if (isRecord(rawServers)) {
		return { servers: rawServers as Record<string, RawServerConfig>, idleTimeoutMs };
	}

	const servers = Object.fromEntries(Object.entries(value).filter(([key]) => key !== "idleTimeoutMs")) as Record<
		string,
		RawServerConfig
	>;

	return { servers, idleTimeoutMs };
}

function normalizeStringArray(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	const items = value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
	return items.length > 0 ? items : null;
}
function normalizeExtensionToFileTypes(value: unknown): string[] | null {
	if (!isRecord(value)) return null;
	const extensions = Object.keys(value).filter(extension => extension.length > 0);
	return extensions.length > 0 ? extensions : null;
}

function normalizeServerConfig(name: string, config: RawServerConfig): ServerConfig | null {
	const command = typeof config.command === "string" && config.command.length > 0 ? config.command : null;
	const fileTypes =
		normalizeStringArray(config.fileTypes) ?? normalizeExtensionToFileTypes(config.extensionToLanguage);
	const rootMarkers = normalizeStringArray(config.rootMarkers) ?? (config.extensionToLanguage ? ["."] : null);
	const languageId =
		typeof config.languageId === "string" && config.languageId.length > 0 ? config.languageId : undefined;

	if (!command || !fileTypes || !rootMarkers) {
		logger.warn("Ignoring invalid LSP server config (missing required fields).", { name });
		return null;
	}

	const args = Array.isArray(config.args)
		? config.args.filter((entry): entry is string => typeof entry === "string")
		: undefined;
	const initOptions = isRecord(config.initOptions)
		? config.initOptions
		: isRecord(config.initializationOptions)
			? config.initializationOptions
			: undefined;

	return {
		...config,
		command,
		args,
		fileTypes,
		rootMarkers,
		languageId,
		...(initOptions ? { initOptions } : {}),
	};
}

const adaptConfig: ConfigFileAdapter<NormalizedConfig> = (content, filePath) =>
	normalizeConfig(parseConfigContent(content, filePath));

function coerceServerConfigs(servers: Record<string, RawServerConfig>): Record<string, ServerConfig> {
	const result: Record<string, ServerConfig> = {};
	for (const [name, config] of Object.entries(servers)) {
		const normalized = normalizeServerConfig(name, config);
		if (normalized) {
			result[name] = normalized;
		}
	}
	return result;
}

function mergeServers(
	base: Record<string, ServerConfig>,
	overrides: Record<string, RawServerConfig>,
): Record<string, ServerConfig> {
	const merged: Record<string, ServerConfig> = { ...base };
	for (const [name, config] of Object.entries(overrides)) {
		if (merged[name]) {
			const candidate = { ...merged[name], ...config };
			const normalized = normalizeServerConfig(name, candidate);
			if (normalized) {
				merged[name] = normalized;
			} else {
				logger.warn("Ignoring invalid LSP overrides (keeping previous config).", { name });
			}
		} else {
			const normalized = normalizeServerConfig(name, config);
			if (normalized) {
				merged[name] = normalized;
			}
		}
	}
	return merged;
}

function applyRuntimeDefaults(servers: Record<string, ServerConfig>): Record<string, ServerConfig> {
	const updated: Record<string, ServerConfig> = { ...servers };

	if (updated.biome) {
		updated.biome = { ...updated.biome, createClient: BiomeClient.create };
	}

	if (updated.swiftlint) {
		updated.swiftlint = { ...updated.swiftlint, createClient: SwiftLintClient.create };
	}

	if (updated.omnisharp?.args) {
		const args = updated.omnisharp.args.map(arg => (arg === PID_TOKEN ? String(process.pid) : arg));
		updated.omnisharp = { ...updated.omnisharp, args };
	}

	return updated;
}

// =============================================================================
// Configuration Loading
// =============================================================================

/**
 * Check if any root marker file exists in the directory
 */
export function hasRootMarkers(cwd: string, markers: string[]): boolean {
	let entries: string[] | null = null;
	for (const marker of markers) {
		// Handle glob-like patterns (e.g., "*.cabal"). Root markers live at the
		// project root, so a one-level readdir is sufficient — and avoids
		// Bun.Glob descending into node_modules for patterns like "**/*.cabal".
		if (marker.includes("*")) {
			if (entries === null) {
				try {
					entries = fs.readdirSync(cwd);
				} catch {
					entries = [];
					logger.warn("Failed to list directory for glob root marker.", { marker, cwd });
				}
			}
			const glob = new Bun.Glob(marker);
			for (const entry of entries) {
				if (glob.match(entry)) {
					return true;
				}
			}
			continue;
		}
		const filePath = path.join(cwd, marker);
		if (fs.existsSync(filePath)) {
			return true;
		}
	}
	return false;
}

/** A shared directory must not become a language server's indexing scope. */
export class UnsafeLspRootError extends Error {
	constructor(root: string) {
		super(
			`Refusing LSP workspace root ${JSON.stringify(root)}. Open a project directory or pass a file inside one; filesystem roots, shared temporary-directory roots and home directories without .git are not safe LSP workspaces.`,
		);
		this.name = "UnsafeLspRootError";
	}
}

function broadLspRoots(): ReadonlySet<string> {
	// Dotfiles repositories may legitimately use the home directory as their root.
	return getProjectDiscoveryCeilings({ includeHome: !fs.existsSync(path.join(os.homedir(), ".git")) });
}

function isBroadLspRoot(root: string, broadRoots: ReadonlySet<string>): boolean {
	const resolved = path.resolve(root);
	const normalized = normalizePathForComparison(resolved);
	return (
		resolved === path.parse(resolved).root || normalized === path.parse(normalized).root || broadRoots.has(normalized)
	);
}

/** Check realpaths for safety without changing the workspace's lexical spelling. */
export function assertSafeLspRoot(cwd: string): string {
	const root = path.resolve(cwd);
	if (isBroadLspRoot(root, broadLspRoots()) || !fs.statSync(root).isDirectory()) {
		throw new UnsafeLspRootError(cwd);
	}
	return root;
}

/** Workspace additions have the same indexing boundary as initialization. */
export function assertSafeLspWorkspaceFolders(folders: unknown): void {
	if (!Array.isArray(folders)) throw new Error("Invalid LSP workspace folders: expected an array");
	for (const folder of folders) {
		if (!isRecord(folder) || typeof folder.uri !== "string") {
			throw new Error("Invalid LSP workspace folder: expected a file URI");
		}
		assertSafeLspRoot(Bun.fileURLToPath(folder.uri));
	}
}

/** Validate raw requests and notifications before they reach a language server. */
export function assertSafeLspWorkspaceMessage(method: string, params: unknown): void {
	if (method === "initialize" && isRecord(params)) {
		if (typeof params.rootPath === "string") {
			if (!path.isAbsolute(params.rootPath)) throw new UnsafeLspRootError(params.rootPath);
			assertSafeLspRoot(params.rootPath);
		}
		if (typeof params.rootUri === "string") assertSafeLspRoot(Bun.fileURLToPath(params.rootUri));
		if (params.workspaceFolders != null) assertSafeLspWorkspaceFolders(params.workspaceFolders);
	} else if (method === "workspace/didChangeWorkspaceFolders") {
		if (!isRecord(params) || !isRecord(params.event)) {
			throw new Error("Invalid LSP workspace folder change: expected event.added");
		}
		assertSafeLspWorkspaceFolders(params.event.added);
	}
}

/** Only inspect ancestors, stopping at the first repository/worktree or broad root. */
function lspProjectAncestors(cwd: string): string[] {
	const ancestors: string[] = [];
	const broadRoots = broadLspRoots();
	// Keep workspace roots lexical, matching document URIs; only safety checks resolve symlinks.
	let dir = path.resolve(cwd);
	for (let depth = 0; depth < 128 && !isBroadLspRoot(dir, broadRoots); depth++) {
		ancestors.push(dir);
		// A gitfile denotes a linked worktree/submodule, not a directory to traverse.
		if (hasRootMarkers(dir, [".git"])) break;
		dir = path.dirname(dir);
	}
	return ancestors;
}

const LSP_CONFIG_FILENAMES = ["lsp.json", ".lsp.json", "lsp.yaml", ".lsp.yaml", "lsp.yml", ".lsp.yml"];
const PROJECT_ROOT_MARKERS = [
	...new Set(Object.values(DEFAULTS).flatMap(config => config.rootMarkers)),
	...LSP_CONFIG_FILENAMES,
];

/**
 * Resolve a target's nearest language project (including nested packages), then its
 * repo/worktree. Otherwise use the safe session directory for files inside it,
 * or a standalone file's own narrow directory.
 * No descendant/sibling search, and no marker can bless a broad directory.
 */
export function resolveLspRoot(cwd: string, targetPath?: string): string {
	const sessionRoot = path.resolve(cwd);
	let start = sessionRoot;
	if (targetPath !== undefined) {
		const target = path.resolve(cwd, targetPath);
		try {
			start = fs.statSync(target).isDirectory() ? target : path.dirname(target);
		} catch (error) {
			if (!isEnoent(error)) throw error;
			// Writes can create a file and its parents; retain the lexical path to
			// the first existing ancestor. Safety comparisons still resolve aliases.
			start = path.dirname(target);
			while (true) {
				try {
					fs.statSync(start);
					break;
				} catch (parentError) {
					if (!isEnoent(parentError) || path.dirname(start) === start) throw parentError;
					start = path.dirname(start);
				}
			}
		}
	} else {
		assertSafeLspRoot(sessionRoot);
	}
	const targetMarkers =
		targetPath === undefined
			? []
			: getServersForFile(loadConfigCandidates(start), targetPath).flatMap(([, config]) =>
					config.disabled ? [] : config.rootMarkers.filter(marker => marker !== "."),
				);
	const markers =
		targetMarkers.length === 0 ? PROJECT_ROOT_MARKERS : [".git", ...LSP_CONFIG_FILENAMES, ...new Set(targetMarkers)];
	for (const dir of lspProjectAncestors(start)) {
		if (hasRootMarkers(dir, markers)) return assertSafeLspRoot(dir);
		const configDirs = getConfigDirPaths("", { user: false, project: true, cwd: dir });
		if (configDirs.some(configDir => hasRootMarkers(configDir, LSP_CONFIG_FILENAMES))) return assertSafeLspRoot(dir);
	}
	assertSafeLspRoot(sessionRoot);
	if (pathIsWithin(sessionRoot, start)) return sessionRoot;
	return assertSafeLspRoot(start);
}

/**
 * Keep a safe session workspace stable while other checkouts are added as folders.
 * A broad launch directory instead needs the targeted file's narrow lexical root.
 */
export function resolveLspClientRoot(cwd: string, targetPath?: string): string {
	try {
		return resolveLspRoot(cwd);
	} catch (error) {
		if (!(error instanceof UnsafeLspRootError) || targetPath === undefined) throw error;
		return resolveLspRoot(cwd, targetPath);
	}
}

/**
 * Check whether any ancestor directory of a file is an LSP project root.
 */
export function hasRootMarkerAncestor(filePath: string, markers: string[]): boolean {
	if (markers.length === 0) return false;

	for (const dir of lspProjectAncestors(path.dirname(path.resolve(filePath)))) {
		if (hasRootMarkers(dir, markers)) return true;
	}
	return false;
}

// =============================================================================
// Local Binary Resolution
// =============================================================================

/**
 * Local bin directories to check before $PATH, ordered by priority.
 * Each entry maps a root marker to the bin directory to check.
 */
const PYTHON_ROOT_MARKERS = [
	"pyproject.toml",
	"ty.toml",
	"requirements.txt",
	"setup.py",
	"setup.cfg",
	"Pipfile",
	"pyrightconfig.json",
	"ruff.toml",
	".ruff.toml",
];

const LOCAL_BIN_PATHS: Array<{ markers: string[]; binDir: string }> = [
	// Node.js - check node_modules/.bin/
	{ markers: ["package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"], binDir: "node_modules/.bin" },
	// Python - check virtual environment bin directories
	{ markers: PYTHON_ROOT_MARKERS, binDir: ".venv/bin" },
	{ markers: PYTHON_ROOT_MARKERS, binDir: ".venv/Scripts" },
	{ markers: PYTHON_ROOT_MARKERS, binDir: "venv/bin" },
	{ markers: PYTHON_ROOT_MARKERS, binDir: "venv/Scripts" },
	{ markers: PYTHON_ROOT_MARKERS, binDir: ".env/bin" },
	{ markers: PYTHON_ROOT_MARKERS, binDir: ".env/Scripts" },
	// Ruby - check vendor bundle and binstubs
	{ markers: ["Gemfile", "Gemfile.lock"], binDir: "vendor/bundle/bin" },
	{ markers: ["Gemfile", "Gemfile.lock"], binDir: "bin" },
	// Go - check project-local bin
	{ markers: ["go.mod", "go.sum", "go.work"], binDir: "bin" },
];

const WINDOWS_LOCAL_EXECUTABLE_EXTENSIONS = [".exe", ".cmd", ".bat"] as const;

function resolveLocalCommand(basePath: string): string | null {
	if (fs.existsSync(basePath)) return basePath;
	if (process.platform !== "win32") return null;

	// Package managers write Windows launchers with executable suffixes in node_modules/.bin.
	for (const extension of WINDOWS_LOCAL_EXECUTABLE_EXTENSIONS) {
		const candidate = `${basePath}${extension}`;
		if (fs.existsSync(candidate)) return candidate;
	}

	return null;
}

function resolveCommandFromLocalRoot(command: string, cwd: string): string | null {
	for (const { markers, binDir } of LOCAL_BIN_PATHS) {
		if (!hasRootMarkers(cwd, markers)) continue;
		const resolved = resolveLocalCommand(path.join(cwd, binDir, command));
		if (resolved) return resolved;
	}
	return null;
}

/** Controls project-local and PATH executable lookup. */
export interface ResolveCommandOptions extends Pick<WhichOptions, "cache" | "PATH"> {
	/** Ordered project roots checked before PATH; defaults to the command cwd. */
	localRoots?: readonly string[];
}

/**
 * Resolve a command to an executable path.
 * Checks project-local bin directories first (bare names only), then falls back to $PATH.
 *
 * @param command - The command name (e.g., "typescript-language-server")
 * @param cwd - Working directory to search from
 * @returns Absolute path to the executable, or null if not found
 */
export function resolveCommand(command: string, cwd: string, options?: ResolveCommandOptions): string | null {
	// A path-like command names one file; joining it onto a project bin dir would turn
	// `/usr/bin/x` into `<root>/node_modules/.bin/usr/bin/x`.
	if (!command.includes("/") && !command.includes("\\")) {
		for (const root of options?.localRoots ?? [cwd]) {
			const resolved = resolveCommandFromLocalRoot(command, root);
			if (resolved) return resolved;
		}
	}

	if (!options) return $which(command);
	return $which(command, { cache: options.cache, PATH: options.PATH });
}

// =============================================================================
// TypeScript Server Selection
// =============================================================================

/**
 * Directory of the package that owns a resolved `tsc`/`tsgo` launcher, or null
 * when the layout is not a recognizable npm install.
 */
function typescriptPackageDir(tscPath: string): string | null {
	let realPath = tscPath;
	try {
		realPath = fs.realpathSync(tscPath);
	} catch {}
	const binDir = path.dirname(tscPath);
	const candidates = [
		// <pkg>/bin/tsc: symlinked node_modules/.bin and global installs
		...(path.basename(path.dirname(realPath)) === "bin" ? [path.dirname(path.dirname(realPath))] : []),
		// node_modules/.bin/tsc.cmd on Windows
		path.join(binDir, "..", "typescript"),
		// npm global prefix on Windows
		path.join(binDir, "node_modules", "typescript"),
	];
	for (const dir of candidates) {
		if (fs.existsSync(path.join(dir, "package.json"))) return dir;
	}
	return null;
}

/**
 * Whether the `tsc` at `tscPath` speaks LSP itself. TypeScript 7 dropped the JS
 * `lib/tsserver.js` that typescript-language-server wraps and exposes
 * `tsc --lsp --stdio` instead; older releases reject the flag with TS5023.
 * Outside an npm layout (e.g. nixpkgs) ask the compiler for its version, run in
 * `cwd` so version-manager shims resolve the project's pinned TypeScript.
 */
function typescriptSpeaksLsp(tscPath: string, cwd: string): boolean {
	const packageDir = typescriptPackageDir(tscPath);
	if (packageDir !== null) return !fs.existsSync(path.join(packageDir, "lib", "tsserver.js"));
	try {
		const { stdout } = Bun.spawnSync([tscPath, "--version"], { cwd, stderr: "ignore", timeout: 3_000 });
		const major = /^Version (\d+)\./.exec(stdout.toString())?.[1];
		return major !== undefined && Number(major) >= 7;
	} catch {
		return false;
	}
}

/**
 * Keep exactly one TypeScript server. `typescript-language-server` needs
 * `lib/tsserver.js`, which a TypeScript 7 workspace no longer ships, so it fails
 * at initialize there; `tsc --lsp` exits on older TypeScript.
 */
function selectTypescriptServer(servers: Record<string, ServerConfig>, cwd: string): void {
	const native = servers["typescript-native"];
	if (!native?.resolvedCommand) return;
	if (typescriptSpeaksLsp(native.resolvedCommand, cwd)) {
		delete servers["typescript-language-server"];
		return;
	}
	delete servers["typescript-native"];
	const server = servers["typescript-language-server"];
	const packageDir = typescriptPackageDir(native.resolvedCommand);
	if (!server || packageDir === null) return;
	// The choice above inspected the package behind `tsc`, but typescript-language-server
	// loads `node_modules/typescript`. Alias layouts split the two (`typescript` →
	// `@typescript/typescript6`, an API-only package without tsserver.js, while `.bin/tsc`
	// links `@typescript/old`), and the server then exits at initialize. `fallbackPath`
	// applies only when the workspace TypeScript is unusable, so regular layouts keep it.
	const tsserver = server.initOptions?.tsserver;
	const tsserverOptions = isRecord(tsserver) ? tsserver : {};
	if (tsserverOptions.fallbackPath !== undefined) return;
	servers["typescript-language-server"] = {
		...server,
		initOptions: {
			...server.initOptions,
			tsserver: { ...tsserverOptions, fallbackPath: path.join(packageDir, "lib", "tsserver.js") },
		},
	};
}

function readMarketplaceLspConfig(root: ClaudePluginRoot): NormalizedConfig | null {
	const catalogPaths = [
		path.resolve(root.path, "..", "..", "marketplace.json"),
		path.resolve(root.path, "..", "..", ".claude-plugin", "marketplace.json"),
	];

	for (const catalogPath of catalogPaths) {
		try {
			const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf-8")) as unknown;
			if (!isRecord(catalog) || !Array.isArray(catalog.plugins)) continue;

			for (const plugin of catalog.plugins) {
				if (!isRecord(plugin) || plugin.name !== root.plugin) continue;

				const lspServers = plugin.lspServers;
				if (typeof lspServers === "string") {
					const configPath = path.resolve(root.path, lspServers);
					if (!pathIsWithin(root.path, configPath)) return null;
					return readConfigFile(configPath, adaptConfig);
				}
				if (isRecord(lspServers)) {
					return normalizeConfig({ servers: lspServers });
				}
				return null;
			}
		} catch {}
	}

	return null;
}

function marketplaceConfigSource(root: ClaudePluginRoot): ConfigFileSource<NormalizedConfig> {
	return {
		read: () => readMarketplaceLspConfig(root),
	};
}

function loadConfigCandidates(
	cwd: string,
	roots = lspProjectAncestors(cwd),
	policy: LspSourcePolicy = DEFAULT_LSP_SOURCE_POLICY,
): LspConfig {
	let mergedServers = coerceServerConfigs(DEFAULTS);
	// Configuration lookup remains available to independent, file-scoped linters.
	if (roots.length === 0) roots.push(cwd);
	const configSources = configFileSources("lsp", cwd, adaptConfig, {
		pluginRootSource: marketplaceConfigSource,
		projectRoots: roots,
		project: policy.projectConfig,
	}).reverse();

	let idleTimeoutMs: number = DEFAULT_IDLE_TIMEOUT_MS;
	for (const source of configSources) {
		const parsed = source.read();
		if (!parsed) continue;
		mergedServers = mergeServers(mergedServers, parsed.servers);
		if (parsed.idleTimeoutMs !== undefined) {
			idleTimeoutMs = parsed.idleTimeoutMs;
		}
	}
	return { servers: applyRuntimeDefaults(mergedServers), idleTimeoutMs };
}

/**

 * Load LSP configuration.
 *
 * Priority (highest to lowest):
 * 1. Project root: lsp.json/.lsp.json/lsp.yml/.lsp.yml/lsp.yaml/.lsp.yaml
 * 2. Project config dirs: .omp/lsp.*, .pi/lsp.*, .claude/lsp.* (+ hidden variants)
 * 3. User config dirs: ~/.omp/agent/lsp.*, ~/.pi/agent/lsp.*, ~/.claude/lsp.* (+ hidden variants)
 * 4. User home root: ~/lsp.*, ~/.lsp.*
 * 5. Auto-detect from project markers + available binaries
 *
 * Config files are merged from lowest to highest priority; later files override earlier settings.
 * `policy.projectConfig: false` drops sources 1-2 (and project-scoped plugins);
 * `policy.localBinaries: false` resolves server binaries from PATH only.
 * Project files and config dirs are inherited through the repository/worktree boundary;
 * nearer project directories override their ancestors without widening the server cwd.
 *
 * Config file format (JSON or YAML):
 * ```json
 * {
 *   "servers": {
 *     "typescript-language-server": {
 *       "command": "typescript-language-server",
 *       "args": ["--stdio", "--log-level", "4"],
 *       "disabled": false
 *     },
 *     "my-custom-server": {
 *       "command": "/path/to/server",
 *       "args": ["--stdio"],
 *       "fileTypes": [".xyz"],
 *       "languageId": "xyz",
 *       "rootMarkers": [".xyz-project"]
 *     }
 *   }
 * }
 * ```
 */
/** Default idle shutdown for language servers; `idleTimeoutMs: 0` (or negative) disables it. */
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

/** Which project-controlled sources LSP config loading may use (`lsp.projectConfig`, `lsp.localBinaries`). */
export interface LspSourcePolicy {
	/** Load server definitions from project files and project-scoped plugins. */
	projectConfig: boolean;
	/** Resolve server binaries from project-local bin directories before PATH. */
	localBinaries: boolean;
}

/** The policy the `lsp.projectConfig` / `lsp.localBinaries` defaults yield. Callers with a session pass its operator policy. */
export const DEFAULT_LSP_SOURCE_POLICY: Readonly<LspSourcePolicy> = { projectConfig: true, localBinaries: true };

/** User-level sources only: what the idle checker falls back to when no session loaded a config for a cwd. */
const USER_ONLY_SOURCE_POLICY: Readonly<LspSourcePolicy> = { projectConfig: false, localBinaries: false };

/**
 * Lookup roots for project-local binaries (none when the policy forbids them), searching PATH
 * fresh so an explicit reload sees servers installed or removed since the last config load.
 */
function localRootsFor(policy: LspSourcePolicy, roots: readonly string[]): ResolveCommandOptions {
	return { localRoots: policy.localBinaries ? roots : [], cache: WhichCachePolicy.Fresh };
}

export function loadConfig(cwd: string, policy: LspSourcePolicy = DEFAULT_LSP_SOURCE_POLICY): LspConfig {
	cwd = path.resolve(cwd);
	const roots = lspProjectAncestors(cwd);
	if (roots.length === 0) roots.push(cwd);
	const { servers: candidates, idleTimeoutMs } = loadConfigCandidates(cwd, roots, policy);

	// Filter to servers whose project markers exist and whose binary resolves (local or $PATH)
	const servers: Record<string, ServerConfig> = {};
	const nested: Record<string, ServerConfig> = {};
	const unresolved: Record<string, ServerConfig> = {};
	const unsafeWorkspace = isBroadLspRoot(cwd, broadLspRoots());
	for (const name in candidates) {
		const config = candidates[name];
		if (config.disabled) continue;
		// File-scoped custom linters do not initialize an LSP workspace.
		if (unsafeWorkspace && !config.createClient) continue;
		if (!roots.some(root => hasRootMarkers(root, config.rootMarkers))) {
			if (config.rootMarkers.length > 0) nested[name] = config;
			continue;
		}
		const resolved = resolveCommand(config.command, cwd, localRootsFor(policy, roots));
		if (!resolved) {
			unresolved[name] = config;
			continue;
		}
		servers[name] = { ...config, resolvedCommand: resolved };
	}
	selectTypescriptServer(servers, cwd);

	return {
		servers,
		idleTimeoutMs,
		nested: { cwd, servers: nested, candidates: { ...nested }, activationFiles: new Set(), external: new Map() },
		unresolved,
		policy,
	};
}

/** Whether `filePath` is `cwd` or below it, compared lexically. */
function isInside(filePath: string, cwd: string): boolean {
	return pathIsWithinLexical(path.resolve(cwd), path.resolve(filePath));
}

/**
 * The nearest directory from `filePath` upward to the filesystem root that holds one of
 * `markers`, or null when none does. The session cwd and its ancestors count: a marker
 * created there after the config loaded, or above a cwd that is a project subdirectory.
 */
function nearestRootMarkerDir(filePath: string, markers: string[]): string | null {
	let dir = path.dirname(filePath);
	while (true) {
		if (hasRootMarkers(dir, markers)) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/**
 * Enable the nested servers that claim `filePath`, a file inside the session cwd, and have a
 * root marker above it, resolving their binary from the nearer of that project and the cwd first.
 */
function activateNestedServers(config: LspConfig, filePath: string): void {
	const nested = config.nested;
	if (!nested || !isInside(filePath, nested.cwd)) return;
	const activated: Record<string, ServerConfig> = {};
	let projectDir: string | undefined;
	for (const [name, serverConfig] of Object.entries(nested.servers)) {
		if (!serverHandlesFile(serverConfig, filePath)) continue;
		const markerDir = nearestRootMarkerDir(filePath, serverConfig.rootMarkers);
		if (!markerDir) continue;
		delete nested.servers[name];
		nested.activationFiles.add(filePath);
		const localRoots = isInside(markerDir, nested.cwd) ? [markerDir, nested.cwd] : [nested.cwd, markerDir];
		const resolved = resolveCommand(
			serverConfig.command,
			nested.cwd,
			localRootsFor(config.policy ?? DEFAULT_LSP_SOURCE_POLICY, localRoots),
		);
		if (!resolved) {
			(config.unresolved ??= {})[name] = serverConfig;
			continue;
		}
		activated[name] = { ...serverConfig, resolvedCommand: resolved };
		projectDir ??= markerDir;
	}
	if (projectDir === undefined) return;
	selectTypescriptServer(activated, projectDir);
	Object.assign(config.servers, activated);
}

/**
 * The servers of the project at `markerDir`, outside the session cwd, resolved from PATH on first
 * use by `name` (whose marker the directory holds), and again once a marker for `name` appears there.
 */
function projectServers(nested: NestedServers, markerDir: string, name: string): ProjectServers {
	const cached = nested.external.get(markerDir);
	if (cached?.considered.has(name)) return cached;
	const project = resolveProjectServers(nested, markerDir);
	nested.external.set(markerDir, project);
	return project;
}

/** Resolve servers at a known project outside the session cwd, without trusting its local binaries. */
function resolveProjectServers(nested: NestedServers, markerDir: string): ProjectServers {
	const servers: Record<string, ServerConfig> = {};
	const unresolved: Record<string, ServerConfig> = {};
	const considered = new Set<string>();
	for (const candidate in nested.candidates) {
		const serverConfig = nested.candidates[candidate];
		if (!hasRootMarkers(markerDir, serverConfig.rootMarkers)) continue;
		considered.add(candidate);
		// No local roots: `.venv/bin` or `node_modules/.bin` of an arbitrary directory never runs.
		const resolved = resolveCommand(serverConfig.command, markerDir, {
			localRoots: [],
			cache: WhichCachePolicy.Fresh,
		});
		if (resolved) servers[candidate] = { ...serverConfig, resolvedCommand: resolved };
		else unresolved[candidate] = serverConfig;
	}
	selectTypescriptServer(servers, markerDir);
	return { servers, unresolved, considered };
}

/**
 * For a file outside the session cwd, each nested server that claims it with the project its
 * nearest root marker names (null when no directory above the file holds one). Empty for files inside the cwd.
 */
function externalProjects(config: LspConfig, filePath: string): Array<[string, ServerConfig, ProjectServers | null]> {
	const nested = config.nested;
	if (!nested || isInside(filePath, nested.cwd)) return [];
	const projects: Array<[string, ServerConfig, ProjectServers | null]> = [];
	for (const name in nested.candidates) {
		const serverConfig = nested.candidates[name];
		if (!serverHandlesFile(serverConfig, filePath)) continue;
		const markerDir = nearestRootMarkerDir(filePath, serverConfig.rootMarkers);
		projects.push([name, serverConfig, markerDir === null ? null : projectServers(nested, markerDir, name)]);
	}
	return projects;
}

function serverHandlesFile(serverConfig: ServerConfig, filePath: string): boolean {
	const ext = path.extname(filePath).toLowerCase();
	const extNoDot = ext.startsWith(".") ? ext.slice(1) : ext;
	const fileName = path.basename(filePath).toLowerCase();
	return serverConfig.fileTypes.some(fileType => {
		// Accept both `.ts` and `ts` forms in user config / fixtures so a
		// missing dot in `fileTypes` doesn't silently exclude the server
		// from extension-based routing (e.g. rename_file's relevance filter).
		const normalized = fileType.toLowerCase();
		const normalizedNoDot = normalized.startsWith(".") ? normalized.slice(1) : normalized;
		return (
			normalized === ext || normalized === fileName || normalizedNoDot === extNoDot || normalizedNoDot === fileName
		);
	});
}

function policyKey(policy: LspSourcePolicy): string {
	return `${policy.projectConfig ? 1 : 0}${policy.localBinaries ? 1 : 0}`;
}

/**
 * Config per LSP root, then per source policy, to avoid repeated file I/O. Sessions with different
 * operator policies share a root without seeing each other's configs; `delete(root)` drops every policy's.
 */
export const configCache = new Map<string, Map<string, LspConfig>>();

function cachedConfig(root: string, policy: LspSourcePolicy): LspConfig {
	let byPolicy = configCache.get(root);
	if (!byPolicy) {
		byPolicy = new Map();
		configCache.set(root, byPolicy);
	}
	const key = policyKey(policy);
	let config = byPolicy.get(key);
	if (!config) {
		config = loadConfig(root, policy);
		byPolicy.set(key, config);
	}
	return config;
}

/**
 * Reread config and re-resolve previously discovered projects before reload compares client identities.
 * Configs are cached per target LSP root, so this covers every cached root the session's clients serve
 * and the ones holding `targetPath`.
 */
export function refreshConfig(cwd: string, policy: LspSourcePolicy, targetPath?: string): LspConfig {
	const clientRoot = resolveLspClientRoot(cwd, targetPath);
	for (const root of [...configCache.keys()]) {
		if (!pathIsWithin(clientRoot, root) && (targetPath === undefined || !pathIsWithin(root, targetPath))) continue;
		const previous = configCache.get(root)?.get(policyKey(policy));
		configCache.delete(root);
		if (!previous) continue;
		const config = cachedConfig(root, policy);
		const nested = config.nested;
		if (!previous.nested || !nested) continue;
		for (const file of previous.nested.activationFiles) activateNestedServers(config, file);
		for (const dir of previous.nested.external.keys()) nested.external.set(dir, resolveProjectServers(nested, dir));
	}
	return getConfig(cwd, policy, targetPath);
}

/**
 * Current client configurations, including those lazily resolved for projects outside the session cwd.
 * A workspace reload passes `clientRoot` to include cached projects sharing its clients.
 */
export function resolvedServerConfigs(config: LspConfig, clientRoot?: string): ServerConfig[] {
	const configs = new Set([config]);
	if (clientRoot !== undefined) {
		for (const [root, byPolicy] of configCache) {
			if (!pathIsWithin(clientRoot, root)) continue;
			for (const cached of byPolicy.values()) configs.add(cached);
		}
	}
	const servers: ServerConfig[] = [];
	for (const current of configs) {
		servers.push(...Object.values(current.servers));
		if (!current.nested) continue;
		for (const { servers: projectServers } of current.nested.external.values()) {
			for (const name in projectServers) servers.push(projectServers[name]);
		}
	}
	return servers;
}

/**
 * The cached config for the LSP root of `cwd` (or of `targetPath`) under `policy`
 * (the calling session's `cfgOperatorLspSources`).
 */
export function getConfig(
	cwd: string,
	policy: LspSourcePolicy = DEFAULT_LSP_SOURCE_POLICY,
	targetPath?: string,
): LspConfig {
	const sessionRoot = path.resolve(cwd);
	// Workspace-only callers already hold a resolved root; reuse its warm configuration.
	if (targetPath === undefined) {
		const cached = configCache.get(sessionRoot)?.get(policyKey(policy));
		if (cached) return cached;
	}
	let root: string;
	try {
		root = resolveLspRoot(cwd, targetPath);
	} catch (error) {
		if (!(error instanceof UnsafeLspRootError)) throw error;
		// Do not disable non-LSP linters. The client boundary rejects unsafe LSP roots.
		logger.warn(error.message);
		root = sessionRoot;
	}
	const config = cachedConfig(root, policy);
	if (targetPath === undefined || root === sessionRoot || pathIsWithin(sessionRoot, root)) return config;
	// A file in another checkout with no server of its own is served by the session's
	// servers, which add that checkout as a workspace folder (resolveLspClientRoot).
	if (getServersForFile(config, targetPath).length > 0) return config;
	try {
		assertSafeLspRoot(sessionRoot);
	} catch (error) {
		if (error instanceof UnsafeLspRootError) return config;
		throw error;
	}
	return cachedConfig(sessionRoot, policy);
}

/**
 * Idle timeout for clients rooted at `cwd`. Clients are shared across sessions, so this takes the
 * shortest positive timeout any session's loaded config set; with none loaded, user-level config decides.
 * Configs are cached per target LSP root, so a client also counts the nested roots it serves.
 */
export function getIdleTimeoutMs(cwd: string): number | undefined {
	const configs: LspConfig[] = [];
	for (const [root, byPolicy] of configCache) {
		if (root === cwd || pathIsWithin(cwd, root)) configs.push(...byPolicy.values());
	}
	if (configs.length === 0) return getConfig(cwd, USER_ONLY_SOURCE_POLICY).idleTimeoutMs;
	let shortest: number | undefined;
	let fallback: number | undefined;
	for (const config of configs) {
		const timeoutMs = config.idleTimeoutMs;
		if (timeoutMs !== undefined && timeoutMs > 0) {
			if (shortest === undefined || timeoutMs < shortest) shortest = timeoutMs;
		} else {
			fallback ??= timeoutMs;
		}
	}
	return shortest ?? fallback;
}
// =============================================================================
// Server Selection
// =============================================================================

/**
 * Find all servers that can handle a file (absolute, or relative to the session cwd) based on
 * extension. Returns servers sorted with primary (non-linter) servers first.
 */
export function getServersForFile(config: LspConfig, file: string): Array<[string, ServerConfig]> {
	const filePath = path.resolve(config.nested?.cwd ?? "", file);
	activateNestedServers(config, filePath);
	const matches = new Map<string, ServerConfig>();
	for (const [name, serverConfig] of Object.entries(config.servers)) {
		if (serverHandlesFile(serverConfig, filePath)) matches.set(name, serverConfig);
	}
	// A file outside the cwd is served by its own project's servers, never another project's.
	for (const [name, , project] of externalProjects(config, filePath)) {
		const server = project?.servers[name];
		if (server) matches.set(name, server);
	}

	// Sort: primary servers (non-linters) first, then linters
	return [...matches].sort((a, b) => {
		const aIsLinter = a[1].isLinter ? 1 : 0;
		const bIsLinter = b[1].isLinter ? 1 : 0;
		return aIsLinter - bIsLinter;
	});
}

/**
 * Why no server handles `filePath`: each server that claims its file type and
 * what it lacks (a binary on PATH, or a root marker above the file).
 */
export function describeMissingServers(config: LspConfig, file: string): string {
	const filePath = path.resolve(config.nested?.cwd ?? "", file);
	const ext = path.extname(filePath) || path.basename(filePath);
	const reasons: string[] = [];
	for (const [name, serverConfig] of Object.entries(config.unresolved ?? {})) {
		if (serverHandlesFile(serverConfig, filePath)) {
			reasons.push(`${name}: \`${serverConfig.command}\` not found on PATH`);
		}
	}
	const missingMarker = (name: string, serverConfig: ServerConfig) =>
		`${name}: no ${serverConfig.rootMarkers.join(", ")} in the file's directory or its parents`;
	const nested = config.nested;
	if (nested && isInside(filePath, nested.cwd)) {
		for (const name in nested.servers) {
			const serverConfig = nested.servers[name];
			if (serverHandlesFile(serverConfig, filePath)) reasons.push(missingMarker(name, serverConfig));
		}
	}
	for (const [name, serverConfig, project] of externalProjects(config, filePath)) {
		if (!project) reasons.push(missingMarker(name, serverConfig));
		else if (project.unresolved[name]) reasons.push(`${name}: \`${serverConfig.command}\` not found on PATH`);
	}
	if (reasons.length === 0) return `No language server handles ${ext} files`;
	return `No language server for ${ext}:\n${reasons.map(reason => `  ${reason}`).join("\n")}`;
}

/**
 * Find the primary server for a file (prefers type-checkers over linters).
 * Used for operations like definition, hover, references that need type intelligence.
 */
export function getServerForFile(config: LspConfig, filePath: string): [string, ServerConfig] | null {
	const servers = getServersForFile(config, filePath);
	return servers.length > 0 ? servers[0] : null;
}
