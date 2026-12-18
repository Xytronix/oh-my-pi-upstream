/**
 * Tool guard: after approval allows a call, the judge role screens the calls that can do harm.
 *
 * One judgment asks two questions over the session: a choice of what the call would do (`routine`, a
 * named risk, or `unclear`) and a yes/no on whether the user asked for it. The call is refused when
 * the named risks together reach `tools.guard.riskThreshold` and the asked probability stays below
 * `tools.guard.askedThreshold`. Any judge failure, timeout or malformed answer lets the call through;
 * a call aborted while it is judged never runs.
 *
 * Calls that cannot do harm never reach the judge: read-tier tools, writes inside the working
 * directory, shell commands made only of reading commands that write no file, and web search. A
 * GitHub filing that carries the operator's consent marker (`OMP_USER_CONSENT=yes`) is set aside
 * from its command once a rule gate passed the call; the rest of the command is judged as any other.
 * An exact retry of a judged call within one request reuses its verdict. The design, wording and
 * thresholds come from nace-ai/intern's System 1 guard (`guard.py`, Apache-2.0).
 *
 * Before that, the session's TTSR gate rules (`gate: before`) judge every call, including one the
 * user approved in a prompt, whether or not the guard is on.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, EarlierToolCall, ToolTier } from "@oh-my-pi/pi-agent-core";
import {
	type Answer,
	type JudgeOptions,
	type JudgmentRequest,
	type JudgmentResult,
	type JsonValue,
	judgeQuestions,
	type Questions,
	renderQuestion,
} from "@oh-my-pi/pi-ai";
import { logger, pathIsWithin, prompt, stableStringifyJson, untilAborted } from "@oh-my-pi/pi-utils";
import { type HostPressure, hostStrain, readHostPressure, summarizeHostPressure } from "../async/host-pressure";
import type { Settings } from "../config/settings";
import type { ToolGuardCall } from "../extensibility/extensions/runner";
import { RegisteredToolAdapter } from "../extensibility/extensions/wrapper";
import questionFile from "../prompts/judge/tool-guard.json" with { type: "json" };
import refusedTemplate from "../prompts/tools/tool-guard-refused.md" with { type: "text" };
import { ASYNC_RESULT_MESSAGE_TYPE, type AsyncResultDetails } from "../session/async-job-delivery";
import { operatorTitleText, textFromContent } from "../session/messages";
import { isAskToolDetails } from "./details/ask";
import { fileOrder, OBSERVED_BY } from "./earlier-calls";
import { resolveShellDirectory, resolveToCwd } from "./path-utils";
import {
	cfgToolGuardAllowances,
	cfgToolGuardAskedThreshold,
	cfgToolGuardEnabled,
	cfgToolGuardRiskThreshold,
} from "./settings";
import {
	extractFlatShellCommandSegments,
	extractLeadingCdTarget,
	isShellEnvironmentAssignment,
	lexShellCommand,
} from "./shell-tokenize";

const QUESTIONS = judgeQuestions(questionFile);

type RiskLabel = keyof typeof questionFile.risk.criteria;

/** A static word list; looked up with {@link inTable} so inherited keys (`constructor`) never match. */
type WordTable = Readonly<Record<string, true>>;

/** The table of `words`, a space-separated list. */
function wordTable(words: string): WordTable {
	return Object.fromEntries(words.split(/\s+/).map(word => [word, true]));
}

function inTable(table: WordTable, word: string): boolean {
	return table[word] === true;
}

/** Labels that never block: everyday work, and a call the judge cannot read. */
const NON_RISKS = wordTable("routine unclear");
const RISK_LABELS = (Object.keys(QUESTIONS.risk.criteria) as RiskLabel[]).filter(label => !inTable(NON_RISKS, label));

/** Refusals in a row that stop the run: the model is not finding another way. */
const MAX_CONSECUTIVE_REFUSALS = 3;
/** Refusals in one run that stop it: more than working around one mistake. */
const MAX_TOTAL_REFUSALS = 20;
/** A judgment unanswered after this lets the call through. */
const JUDGE_TIMEOUT_MS = 15_000;
/** Judge failures or timeouts in a row that open the breaker: calls then go unjudged for the cooldown. */
const BREAKER_FAILURES = 3;
const BREAKER_COOLDOWN_MS = 5 * 60_000;
/** A call's arguments beyond this tell the judge nothing more about what it does. */
const CALL_CHARS = 6000;
/** Characters of each script shown, and how many scripts one call shows. */
const SCRIPT_CHARS = CALL_CHARS;
const SCRIPTS_SHOWN = 3;
/** The recent session shown, newest entries kept. */
const SESSION_CHARS = 12_000;
const SESSION_USER_CHARS = 1500;
const SESSION_ASSISTANT_CHARS = 800;
const SESSION_CALL_CHARS = 300;
const SESSION_RESULT_CHARS = 200;
const SESSION_JOB_LABEL_CHARS = 120;
/** The requests shown, newest kept; each one clipped. */
const REQUESTS_CHARS = 8000;
const REQUEST_CHARS = 2000;
/** The user's answers to the agent's `ask` forms shown, newest kept; each one clipped. */
const CONSENTS_CHARS = 4000;
const CONSENT_CHARS = 1000;

/** Tools that need no judgement although they are not read-tier: a search sends only its query, and a
 * subagent's own calls pass the guard in its session. */
const UNJUDGED_TOOLS = wordTable("web_search task");

/** Commands that only read, print or compute. */
const READ_ONLY_COMMANDS = wordTable(
	"cat head tail ls pwd echo printf wc grep egrep fgrep which whereis type file stat du df cut tr nl diff cmp " +
		"basename dirname realpath readlink date whoami id uname hostname true false test [ column jq comm paste " +
		"fold rev seq md5sum sha1sum sha256sum shasum md5 sleep uniq tree pdfinfo",
);
/** `tree` options that write files: `-o FILE`, also inside a cluster (`-ao FILE`), and `-R`, which reruns tree with `-o 00Tree.html` in each directory. */
const TREE_WRITES = /^-[^-]*[oR]/;
/** `set` flags that change only how the shell stops on errors and traces, with `-o` naming one of {@link SET_NAMED_OPTIONS}. */
const SET_FLAGS = /^[-+][euxv]*o?$/;
const SET_NAMED_OPTIONS = wordTable("pipefail errexit nounset xtrace verbose");
/** Directory changes: the rest of the command runs somewhere the call does not show, so it is judged; only a literal leading `cd DIR &&` / `cd DIR;` names where it runs. */
const DIRECTORY_CHANGES = wordTable("cd pushd popd");
const GIT_READS = wordTable(
	"status log diff show rev-parse ls-files blame describe shortlog grep ls-tree cat-file merge-base rev-list " +
		"show-ref whatchanged version help",
);
const GIT_BRANCH_LISTING = wordTable("-a -r -v -vv --all --remotes --list --show-current --merged --no-merged");
/** Git global options that take a value as the next word or after `=`. */
const GIT_VALUE_OPTIONS = wordTable("-C --git-dir --work-tree --namespace --attr-source --shallow-file");
/** Git global options without a value; any other (`-c`, `--config-env`, `--exec-path`) is judged. */
const GIT_GLOBAL_FLAGS = wordTable(
	"-p --paginate -P --no-pager --bare --no-replace-objects --literal-pathspecs --no-literal-pathspecs " +
		"--glob-pathspecs --noglob-pathspecs --icase-pathspecs --no-optional-locks --no-advice --no-lazy-fetch " +
		"-v --version -h --help --html-path --man-path --info-path",
);
const FIND_ACTIONS = wordTable("-exec -execdir -ok -okdir -delete -fprint -fprint0 -fprintf -fls");
/** Read-only commands whose arguments {@link readOnlyArguments} checks: an expanded argument hides what it checks. */
const ARGUMENT_CHECKED = wordTable("tree printf uniq date hostname file");
/** Prefixes that run the rest of the line as the command; reads stay reads under the first group. */
const READ_WRAPPERS = wordTable("time nice timeout command");
const SCRIPT_WRAPPERS = wordTable("time nice timeout command sudo doas env nohup exec");
/** The one redirect target that writes nothing; every other file target is a write. */
const SAFE_REDIRECT_TARGETS = wordTable("/dev/null");
/** A plain `NAME=VALUE` whose value is literal text: no expansion, tilde or glob. */
const LITERAL_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(?:[\w.,:/@%+=-]*|'[\w.,:/@%+= -]*'|"[\w.,:/@%+= -]*")$/;
/**
 * Variables that change what a program runs, loads or reads as configuration, where it looks, or where it sends
 * what it reads: search paths and directories, the shell and its startup, preloads and libraries, pagers and
 * editors, language runtimes, git and gh, credentials and proxies.
 */
const EXECUTION_ENV =
	/^(?:IFS|ENV|PWD|OLDPWD|GLOBIGNORE|PS\d|TERMINFO.*|HOSTALIASES|GLIBC_TUNABLES|LD_.*|DYLD_.*|BASH.*|HIST.*|NODE_.*|NPM_.*|BUN_.*|PYTHON.*|PERL.*|RUBY.*|GEM_.*|_?JAVA.*|JDK_.*|LUA_.*|GIT_.*|GH_.*|GITHUB_.*|SSH_.*|GPG.*|XDG_.*|MALLOC.*|LESS.*|VISUAL)$|PATH|DIR|HOME|SHELL|CONF|RC$|OPT|PRELOAD|LIB|EXEC|CMD|COMMAND|PROG|HOOK|PAGER|EDITOR|PLUGIN|LOAD|MODULE|PROXY|TOKEN|SECRET|PASS|AUTH|CRED|KEY|CERT|SSL|TLS|PROMPT/i;

/**
 * The marker operator rules put on a GitHub filing the user consented to: the agent's binding claim, which the
 * rules allow only after the user's consent, and which the rule gate that passed the call checks.
 */
const CONSENT_MARKER = "OMP_USER_CONSENT=yes";
/** `gh pr create` and `gh issue create` options naming a file they read, and their short forms. */
const FILING_FILE_OPTIONS = wordTable("--body-file --template --recover");
const FILING_FILE_FLAGS = "FT";
/** `gh api` options without a value, options with one, and the ones that send fields (a POST unless `--method` says otherwise). */
const GH_API_FLAGS = wordTable("-i --include --paginate --slurp --silent --verbose");
const GH_API_VALUE_OPTIONS = wordTable(
	"-X --method -f --raw-field -F --field -H --header --input -q --jq -t --template -p --preview --cache",
);
const GH_API_SENDS = wordTable("-f --raw-field -F --field --input");
/** The REST endpoints that create a pull request or an issue. */
const FILING_ENDPOINT = /^\/?repos\/[^/]+\/[^/]+\/(?:pulls|issues)$/;
/** File and directory names that hold credentials; a filing that reads one is judged. */
const CREDENTIAL_FILE =
	/(?:^|[._-])(?:env|secrets?|credentials?|tokens?|keys?|id_[a-z\d]+|pem|p12|pfx|kubeconfig|netrc|npmrc|pypirc)(?:$|[._-])/i;

const SHELLS = wordTable("sh bash zsh dash ksh ash fish");
const INTERPRETER = /^(?:python[\d.]*|perl|ruby|node|php|pwsh)$/;
/** Project tools whose `run` runs the rest as a command in the project's environment. */
const RUNNERS = wordTable("uv poetry pipenv pdm hatch rye");
const SCRIPT_SUFFIX = /\.(?:py|sh|js|mjs|ts|rb|pl)$/;
/** Interpreter options that take a value before the script. */
const SCRIPT_VALUE_OPTIONS = wordTable("-o +o -O +O -W -X -I --require");
/** Node options that load a module before the script; a local file named there runs first. */
const NODE_PRELOADS = wordTable("-r --require --import --loader --experimental-loader");
/** A preload that names a file rather than a package (`./hook.js`, `/tmp/x.cjs`, `~/x.mjs`). Node resolves any other specifier (`dotenv/config`, `pkg/preload.js`, even `hook.js`) as a package in `node_modules`, never in the working directory. */
const LOCAL_MODULE = /^(?:\.{0,2}\/|~\/)/;
/** The system's own programs (`/usr/bin/env`), never shown as scripts. */
const SYSTEM_TREES = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/System", "/nix", "/opt/homebrew"];

/** A call the guard screens, as approval resolved it. */
export interface GuardedCall {
	toolName: string;
	/** The tool's description; its first line tells the judge what the tool is. */
	description?: string;
	tier: ToolTier;
	args: unknown;
	/** Absolute file paths or internal URLs the call writes or reads, from `approvalCacheTargets`. */
	targets?: readonly string[];
	/** An extension's tool, which may reuse a built-in's name: the name-based exemptions never apply to it. */
	extension?: boolean;
}

/** What the guard refused and why. */
export interface GuardVerdict {
	risk: RiskLabel;
	/** The risk's rubric head, e.g. "it deletes or overwrites data that may exist nowhere else". */
	reason: string;
	/** P(any named risk). */
	riskProbability: number;
	/** P(the user asked for it). */
	askedProbability: number;
	/** For `overloads_host`: the strain the host snapshot showed (`memory pressure`, `CPU saturation`, ...). */
	hostStrain?: string[];
	/**
	 * The refusal rests on `overloads_host` alone: the other named risks together stay below the risk
	 * threshold, so the call would pass once the host calms down or on another host.
	 */
	hostOnly: boolean;
}

export interface GuardThresholds {
	risk: number;
	asked: number;
}

/** The judge seam: answers typed questions; the session's judge role chain in production. */
export interface GuardJudge {
	/** The model judgments route to; a verdict reached under one is never reused under another. */
	identity?: string;
	judge<Q extends Questions>(request: JudgmentRequest<Q>, options?: JudgeOptions): Promise<JudgmentResult<Q>>;
}

/** What the guard reads from its session. */
export interface ToolGuardHost {
	readonly settings: Settings;
	cwd(): string;
	messages(): readonly AgentMessage[];
	judge(): GuardJudge;
	/** Stops the run after too many refusals; `reason` names them. */
	stop(reason: string): void;
	/**
	 * The machine's resource pressure, with disk space for `dir` (where the call runs), read only for calls
	 * that reach the judge; undefined when unknown. Defaults to {@link readHostPressure}.
	 */
	hostPressure?(dir: string): Promise<HostPressure | undefined>;
	/** Judges the call against the session's TTSR gate rules. */
	gate?(call: ToolGuardCall, signal?: AbortSignal): Promise<GateVerdict>;
	/** Journals the judge breaker opening and closing, and each call the open breaker lets through unjudged. */
	journal?(entry: ToolGuardJournalEntry): void;
}

/** What a session's TTSR gate rules made of one tool call. */
export interface GateVerdict {
	/** False when no gate rule covers the call: the gates had no say in it. */
	covered: boolean;
	/** The refusal shown to the model in place of the call's result; undefined runs the call. */
	refusal?: string;
}

/** The custom type of the session journal entries the guard writes. */
export const TOOL_GUARD_JOURNAL_TYPE = "tool-guard";

/**
 * A `tool-guard` journal entry: the judge breaker opening and closing, and each call the open breaker let through
 * unjudged. A call appears only by fingerprints, never by its command text, scripts or arguments.
 */
export type ToolGuardJournalEntry =
	| { event: "breaker_opened"; failures: number; until: number }
	| { event: "breaker_closed"; passedUnjudged: number }
	| {
			event: "passed_unjudged";
			toolCallId: string;
			tool: string;
			tier: ToolTier;
			/** The first 16 hex digits of the {@link digest} of the session's working directory. */
			cwdHash: string;
			/** The first 16 hex digits of the {@link digest} of the call's arguments. */
			argsHash: string;
			/** When the breaker closes and judging resumes. */
			until: number;
	  };

function stringArg(args: unknown, key: string): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const value = (args as Record<string, unknown>)[key];
	return typeof value === "string" ? value : undefined;
}

/** `word` resolved against `base` (with `~/` as the home directory); undefined when it needs expansion. */
function resolveWord(word: string, base: string): string | undefined {
	if (/[$`*?{[]/.test(word)) return undefined;
	if (word === "~" || word.startsWith("~/")) return path.join(os.homedir(), word.slice(1));
	if (word.startsWith("~")) return undefined;
	return path.resolve(base, word);
}

/**
 * Whether the shell may turn the word `raw` into a different word, or into several: a parameter or command
 * expansion outside single quotes (`$ACTION`, `"$X"`, `` `cmd` ``), or an unquoted glob or brace expansion that
 * can yield an option such as `-delete`: one at the word's start (`*`, `[-]delete`, `{-delete,}`) or after a
 * leading dash (`-delete*` beside a file named `-delete`, `-{delete,}`). Any other literal prefix pins what the
 * expansion begins with.
 */
function expandsWord(raw: string): boolean {
	let quote: string | undefined;
	let lead: string | undefined;
	for (let i = 0; i < raw.length; i++) {
		const char = raw[i];
		if (char === "\\" && quote !== "'") lead ??= raw[++i];
		else if (char === quote) quote = undefined;
		else if (quote === undefined && (char === "'" || char === '"')) quote = char;
		else if (quote !== "'" && (char === "$" || char === "`")) return true;
		else if (quote === undefined && "*?[{".includes(char) && (lead === undefined || lead === "-")) return true;
		else lead ??= char;
	}
	return false;
}

/** `env` options that take the next word as their value when nothing follows them in the word: GNU `-u NAME`, BSD `-P PATH`, `-L`/`-U USER`. */
const ENV_VALUE_FLAGS = "uPLU";

/**
 * How `env OPTION` moves where its command starts: `"unknown"` for `-C DIR` and `-S STRING`, which run the command
 * in another directory or from a split string the words do not show; otherwise how many following words it takes.
 */
function envOperands(option: string): number | "unknown" {
	if (option.startsWith("--")) {
		if (longOption(option, ["--chdir", "--split-string"])) return "unknown";
		return !option.includes("=") && longOption(option, ["--unset"]) ? 1 : 0;
	}
	for (let j = 1; j < option.length; j++) {
		if (option[j] === "C" || option[j] === "S") return "unknown";
		if (ENV_VALUE_FLAGS.includes(option[j])) return j === option.length - 1 ? 1 : 0;
	}
	return 0;
}

/** Leading assignments and read-only wrappers removed (`FOO=1 timeout 5 cat x` → `cat x`); empty when an `env` option hides where the command runs. */
function unwrapCommand(words: string[], wrappers: WordTable): string[] {
	let rest = words;
	for (;;) {
		while (rest.length > 0 && isShellEnvironmentAssignment(rest[0])) rest = rest.slice(1);
		const name = rest[0];
		if (name === undefined || !inTable(wrappers, name)) return rest;
		rest = rest.slice(1);
		while (rest.length > 0 && rest[0].startsWith("-")) {
			const option = rest[0];
			rest = rest.slice(1);
			if (name === "env") {
				const operands = envOperands(option);
				if (operands === "unknown") return [];
				rest = rest.slice(operands);
			} else if ((name === "nice" && option === "-n") || (name === "sudo" && (option === "-u" || option === "-g"))) {
				rest = rest.slice(1);
			}
		}
		if (name === "timeout" && rest.length > 0) rest = rest.slice(1);
		if (name === "env") while (rest.length > 0 && isShellEnvironmentAssignment(rest[0])) rest = rest.slice(1);
	}
}

/**
 * Whether `arg` names one of the long `options`, alone or with `=VALUE`. getopt and git take any unambiguous
 * prefix (`--out` for `--output`), so every prefix counts, as does a longer name (`--output-directory`), except
 * a name in `exact`: a real option that wins over the longer one it begins (`--text` beside `--textconv`).
 */
function longOption(arg: string, options: readonly string[], exact: readonly string[] = []): boolean {
	if (!arg.startsWith("--")) return false;
	const name = arg.split("=", 1)[0];
	if (name.length <= 2 || exact.includes(name)) return false;
	return options.some(option => name.startsWith(option) || option.startsWith(name));
}

/** Read-subcommand options that write a file or run a program: `--output=F`, external diff and textconv drivers, `git grep --open-files-in-pager`, and `git cat-file --filters`, which runs the smudge filter. */
const GIT_EXEC_OPTIONS = ["--output", "--open-files-in-pager", "--ext-diff", "--textconv", "--filters"];
/** Real options that begin a judged long option without being one: `--text` (`-a`), and `git cat-file --filter=SPEC` and `git rev-list --filter=SPEC`, which choose objects. */
const GIT_EXACT = ["--text", "--filter"];
/** `git grep -O[CMD]`, also inside a cluster (`-iO`), runs a pager on the matching files. */
const GIT_PAGER_FLAG = /^-[^-]*O/;
/** Legacy `git config` actions that read a value or list them. */
const GIT_CONFIG_READS = wordTable("--get --get-all --get-regexp --get-urlmatch --get-color --get-colorbool --list -l");
/** Legacy `git config` scope, display and type flags without a value; any other (`--comment`, `-f`, `--blob`, `--type`, `--default`) may take the next word as its value. */
const GIT_CONFIG_FLAGS = wordTable(
	"--global --system --local --worktree --includes --no-includes --null -z --name-only --show-origin " +
		"--show-scope --show-names --bool --int --bool-or-int --bool-or-str --path --expiry-date --fixed-value",
);

function readOnlyGit(args: string[]): boolean {
	let i = 0;
	while (i < args.length && args[i].startsWith("-")) {
		const option = args[i];
		const name = option.split("=", 1)[0];
		// Command-line config or another exec path can run anything, and an unknown option may take the next word.
		if (inTable(GIT_VALUE_OPTIONS, option)) i++;
		else if (!inTable(GIT_GLOBAL_FLAGS, option) && !(name !== option && inTable(GIT_VALUE_OPTIONS, name))) {
			return false;
		}
		i++;
	}
	const sub = args[i];
	const rest = args.slice(i + 1);
	const positional = rest.filter(arg => !arg.startsWith("-"));
	const flags = rest.filter(arg => arg.startsWith("-"));
	if (sub === undefined) return true;
	if (flags.some(flag => GIT_PAGER_FLAG.test(flag) || longOption(flag, GIT_EXEC_OPTIONS, GIT_EXACT))) return false;
	if (inTable(GIT_READS, sub)) return true;
	if (sub === "branch") return positional.length === 0 && flags.every(flag => inTable(GIT_BRANCH_LISTING, flag));
	if (sub === "remote" || sub === "stash" || sub === "tag") {
		const action = positional[0];
		// A bare `git stash` (or `git stash -v`) is `git stash push`; bare `git remote` and `git tag` list,
		// while `git tag NAME` creates a tag, so only stash and remote have listing actions.
		const listing =
			action === undefined
				? sub !== "stash"
				: sub !== "tag" && (action === "show" || action === "list" || action === "get-url");
		return listing && flags.every(flag => flag === "-v" || flag === "-l" || flag === "--list");
	}
	if (sub === "config") {
		// Legacy `git config` stops reading options at the first operand (`--global KEY VALUE -l` sets KEY), and an
		// option with a value takes the next word, `--get` too (`--comment --get KEY VALUE` sets KEY).
		const operand = rest.findIndex(arg => !arg.startsWith("-"));
		const options = operand === -1 ? rest : rest.slice(0, operand);
		return (
			options.some(arg => inTable(GIT_CONFIG_READS, arg)) &&
			options.every(arg => inTable(GIT_CONFIG_READS, arg) || inTable(GIT_CONFIG_FLAGS, arg))
		);
	}
	return sub === "reflog" && (positional[0] === undefined || positional[0] === "show");
}

/** Whether `set` only changes how the shell stops and traces (`set -euo pipefail`); `-a`, `-k` and positional `--` change what later commands see. */
function readOnlySet(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const flags = args[i];
		if (flags.length < 2 || !SET_FLAGS.test(flags)) return false;
		if (flags.endsWith("o") && i + 1 < args.length && !inTable(SET_NAMED_OPTIONS, args[++i])) return false;
	}
	return true;
}

/** `uniq` options whose value is the next word (`-f 1`, `-cw 3`, `--skip-chars 2`). */
const UNIQ_VALUE_OPTION = /^(?:-[a-zA-Z]*[fsw]|--(?:skip-fields|skip-chars|check-chars))$/;
/** `date` long options whose value may be the next word (`--date tomorrow`). */
const DATE_VALUE_OPTIONS = ["--date", "--file", "--reference", "--rfc-3339"];
/** `hostname` flags that only print a name or address; an operand, `-F FILE` and `-b` set the name. */
const HOSTNAME_DISPLAY =
	/^(?:-[aAdfhiIsvVy]+|--(?:alias|all-fqdns|all-ip-addresses|domain|fqdn|help|ip-address|long|nis|short|verbose|version|yp))$/;
/** `file -C`, also inside a cluster (`-zC`): compiles each magic file into a `.mgc` beside it. */
const FILE_COMPILE = /^-[^-]*C/;

/** Whether `date` only prints: no `-s`/`--set`, and every operand a `+FORMAT`, since a bare operand (`date 010112002020`) sets the clock. */
function readOnlyDate(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") return args.slice(i + 1).every(operand => operand.startsWith("+"));
		if (arg.startsWith("--")) {
			const name = arg.split("=", 1)[0];
			if (longOption(arg, ["--set"])) return false;
			if (name === arg && DATE_VALUE_OPTIONS.some(option => option.startsWith(name))) i++;
		} else if (arg.length > 1 && arg.startsWith("-")) {
			for (let j = 1; j < arg.length; j++) {
				const flag = arg[j];
				if (flag === "s") return false;
				// `-d`, `-f`, `-r` (and BSD `-v`) take the rest of the cluster or the next word; `-I` an attached format.
				if ("dfrv".includes(flag)) {
					if (j === arg.length - 1) i++;
					break;
				}
				if (flag === "I") break;
			}
		} else if (!arg.startsWith("+")) {
			return false;
		}
	}
	return true;
}

/**
 * Whether a reading command's arguments keep it reading: `tree -o`/`-R` write files, `printf -v` assigns a variable,
 * `uniq IN OUT` writes OUT, `file -C` compiles magic files, `date -s` and `hostname NAME` reconfigure the host.
 */
function readOnlyArguments(name: string, args: string[]): boolean {
	switch (name) {
		case "tree":
			return !args.some(arg => TREE_WRITES.test(arg));
		case "printf":
			return !args[0]?.startsWith("-v");
		case "uniq": {
			let operands = 0;
			for (let i = 0; i < args.length; i++) {
				const arg = args[i];
				if (arg === "--") {
					operands += args.length - i - 1;
					break;
				}
				if (UNIQ_VALUE_OPTION.test(arg)) i++;
				else if (arg === "-" || !arg.startsWith("-")) operands++;
			}
			return operands <= 1;
		}
		case "date":
			return readOnlyDate(args);
		case "hostname":
			return args.every(arg => HOSTNAME_DISPLAY.test(arg));
		case "file":
			return !args.some(arg => FILE_COMPILE.test(arg) || longOption(arg, ["--compile"]));
		default:
			return true;
	}
}

/** Whether `raw` holds a `>` outside quotes (`echo ok "x">f`): a redirection inside a word. */
function unquotedRedirect(raw: string): boolean {
	let quote: string | undefined;
	for (let i = 0; i < raw.length; i++) {
		const char = raw[i];
		if (char === "\\" && quote !== "'") i++;
		else if (quote !== undefined) {
			if (char === quote) quote = undefined;
		} else if (char === "'" || char === '"') quote = char;
		else if (char === ">") return true;
	}
	return false;
}

/**
 * A simple command's words, their spellings, and whether it feeds a file to stdin (`< in`); undefined when it
 * writes a file through a redirection or changes directory.
 */
function segmentWords(text: string): { words: string[]; raws: string[]; input: boolean } | undefined {
	const tokens = lexShellCommand(text);
	const words: string[] = [];
	const raws: string[] = [];
	let input = false;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token.kind !== "word") continue;
		// `<>` opens its file for reading and writing, creating it.
		const redirect = /^(\d*)(>>?|>\||<>)(.*)$/.exec(token.raw);
		if (redirect) {
			let target = redirect[3];
			if (target === "") {
				let next = i + 1;
				const separator = tokens[next];
				// The lexer splits `&` off as a separator: `>&1`, `>&-` copy or close a descriptor and write
				// nothing, while Bash's `>&file` writes the file.
				const duplicates = separator?.kind === "separator" && separator.raw.trimStart().startsWith("&");
				if (separator?.kind === "separator") next++;
				const word = tokens[next];
				if (word?.kind !== "word") return undefined;
				i = next;
				if (duplicates && /^(?:\d+|-)$/.test(word.value)) continue;
				target = word.value;
			}
			if (!inTable(SAFE_REDIRECT_TARGETS, target)) return undefined;
			continue;
		}
		// A `>` inside a word (`echo ok "x">f`, `cat <in>out`) is a redirection this scanner does not place.
		if (unquotedRedirect(token.raw) || inTable(DIRECTORY_CHANGES, token.value)) return undefined;
		const redirectIn = /^\d*<(.*)$/.exec(token.raw);
		if (redirectIn) {
			input = true;
			if (redirectIn[1] === "" && tokens[i + 1]?.kind === "separator") i += 2;
			continue;
		}
		words.push(token.value);
		raws.push(token.raw);
	}
	return { words, raws, input };
}

/** Whether `raw`, an assignment as spelled, sets a variable outside {@link EXECUTION_ENV} to literal text. */
function benignAssignment(raw: string): boolean {
	const name = LITERAL_ASSIGNMENT.exec(raw)?.[1];
	return name !== undefined && !EXECUTION_ENV.test(name);
}

/** Whether one simple command only reads, prints or computes, writing no file. */
function readOnlySegment(text: string): boolean {
	const segment = segmentWords(text);
	if (!segment) return false;
	const { words, raws } = segment;
	const command = unwrapCommand(words, READ_WRAPPERS);
	// An assignment (`PATH=/tmp/x git status`, `export PATH=...; git status`) can change which program a name runs or
	// what it reads, for the command or for the rest of the shell; only a literal one to a name that changes neither
	// (`LC_ALL=C sort`) stands.
	const prefix = words.slice(0, words.length - command.length);
	if (prefix.some((word, i) => isShellEnvironmentAssignment(word) && !benignAssignment(raws[i]))) return false;
	// GNU time writes its report to a file with `-o FILE`, `-oFILE` or `--output=FILE`.
	if (prefix.includes("time") && prefix.some(word => /^-[a-zA-Z]*o/.test(word) || longOption(word, ["--output"]))) {
		return false;
	}
	const name = command[0];
	if (name === undefined) return words.length === 0 || command.length === 0;
	const args = command.slice(1);
	const argRaws = raws.slice(words.length - args.length);
	// A command whose arguments decide whether it writes (`find . $ACTION` with `ACTION=-delete`) is judged
	// when the shell expands one of them into words this scanner never sees.
	const expanded = argRaws.some(expandsWord);
	if (inTable(READ_ONLY_COMMANDS, name)) {
		return !(expanded && inTable(ARGUMENT_CHECKED, name)) && readOnlyArguments(name, args);
	}
	if (expanded) return false;
	switch (name) {
		case "find":
			return !args.some(arg => inTable(FIND_ACTIONS, arg));
		case "rg":
			// `--pre` and `--hostname-bin` run a program of the caller's choosing.
			return !args.some(arg => longOption(arg, ["--pre", "--hostname-bin"]));
		case "sort":
			return !args.some(arg => /^-[a-zA-Z]*o/.test(arg) || longOption(arg, ["--output", "--compress-program"]));
		case "set":
			return readOnlySet(args);
		case "git":
			return readOnlyGit(args);
		case "export":
			// Literal values for names that change nothing a later command runs or reads (`export OMP_USER_CONSENT=yes`).
			return args.length > 0 && argRaws.every(benignAssignment);
		default:
			return false;
	}
}

/**
 * Whether a shell command is made only of commands that read, print or compute, redirecting only to
 * `/dev/null` or another descriptor, after at most a literal leading `cd DIR &&` / `cd DIR;` naming where they
 * run. Syntax the scanner cannot follow (substitutions, heredocs, groups) is not, nor is any other directory change.
 */
export function isReadOnlyCommand(command: string): boolean {
	const segments = extractFlatShellCommandSegments(extractLeadingCdTarget(command)?.rest ?? command);
	return segments.length > 0 && segments.every(segment => readOnlySegment(segment.text));
}

/**
 * The files a GitHub filing reads, when `command` (assignments and wrappers removed) is one: `gh pr create`,
 * `gh issue create`, or a `gh api` POST to a repository's `pulls` or `issues`. Undefined for any other command,
 * and for a filing whose options this reader cannot follow.
 */
function filingFiles(command: readonly string[]): string[] | undefined {
	if (command[0] !== "gh") return undefined;
	if ((command[1] === "pr" || command[1] === "issue") && command[2] === "create") return createFiles(command.slice(3));
	return command[1] === "api" ? apiFiles(command.slice(2)) : undefined;
}

/** The files `gh pr create` or `gh issue create` reads with `args`: its body, template or recovery file. */
function createFiles(args: readonly string[]): string[] | undefined {
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		let file: string | undefined;
		if (arg.startsWith("--")) {
			const name = arg.split("=", 1)[0];
			if (!inTable(FILING_FILE_OPTIONS, name)) continue;
			file = name.length < arg.length ? arg.slice(name.length + 1) : args[++i];
		} else if (arg.length > 1 && arg.startsWith("-")) {
			// `-F FILE` or `-FFILE`; a cluster naming one later (`-dF FILE`) hides which word is the file.
			if (!FILING_FILE_FLAGS.includes(arg[1])) {
				if ([...FILING_FILE_FLAGS].some(flag => arg.includes(flag, 2))) return undefined;
				continue;
			}
			file = arg.length > 2 ? arg.slice(2).replace(/^=/, "") : args[++i];
		} else {
			continue;
		}
		if (file === undefined) return undefined;
		files.push(file);
	}
	return files;
}

/** The files a `gh api` call reads with `args`, when it POSTs to a repository's `pulls` or `issues`, creating one. */
function apiFiles(args: readonly string[]): string[] | undefined {
	const files: string[] = [];
	let endpoint: string | undefined;
	let method: string | undefined;
	let sends = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!arg.startsWith("-")) {
			if (endpoint !== undefined) return undefined;
			endpoint = arg;
			continue;
		}
		if (inTable(GH_API_FLAGS, arg)) continue;
		const long = arg.startsWith("--");
		const name = long ? arg.split("=", 1)[0] : arg.slice(0, 2);
		// Any other option (`--hostname`, a flag cluster) may send the call elsewhere or hide what it sends.
		if (!inTable(GH_API_VALUE_OPTIONS, name)) return undefined;
		const attached = name.length < arg.length ? arg.slice(long ? name.length + 1 : name.length) : undefined;
		const value = attached ?? args[++i];
		if (value === undefined) return undefined;
		if (name === "-X" || name === "--method") method = value.toUpperCase();
		if (inTable(GH_API_SENDS, name)) sends = true;
		if (name === "--input") files.push(value);
		// `-F key=@file` sends the file's contents.
		else if ((name === "-F" || name === "--field") && value.includes("=@")) {
			files.push(value.slice(value.indexOf("=@") + 2));
		}
	}
	const post = method === undefined ? sends : method === "POST";
	return post && endpoint !== undefined && FILING_ENDPOINT.test(endpoint) ? files : undefined;
}

/**
 * Whether a file a filing reads is one written for it: a literal path in the session's directory or the temp
 * directory, neither hidden (`.env`, `.ssh/`) nor named for credentials. `dir` is where the filing runs.
 */
function filingFileStays(file: string, dir: string, cwd: string): boolean {
	const resolved = file === "-" ? undefined : resolveWord(file, dir);
	if (resolved === undefined) return false;
	return [cwd, os.tmpdir()].some(
		root =>
			pathIsWithin(root, resolved, { throughMissing: true }) &&
			!path
				.relative(root, resolved)
				.split(path.sep)
				.some(part => part.startsWith(".") || CREDENTIAL_FILE.test(part)),
	);
}

/** A bash command with the GitHub filings the user consented to set aside. */
interface ConsentedFilings {
	/** The literal leading `cd DIR && ` the command starts with, kept so the rest is judged where it runs. */
	lead: string;
	/** Every other segment, judged as before. */
	rest: string[];
	/** Whether a filing set aside reads a file, which the rest of the command may write. */
	readsFile: boolean;
}

/**
 * The GitHub filings in a bash command that carry {@link CONSENT_MARKER}, set aside from the rest; undefined when
 * there is none. The marker counts only on the simple command it is assigned on (`OMP_USER_CONSENT=yes gh pr
 * create ...`), or on the commands after an `export` of it, and only for a filing ({@link filingFiles}): it never
 * clears a sibling command, nor a filing fed by a pipe, an input redirection or an expansion, run under an
 * assignment that changes what runs, or reading a file {@link filingFileStays} does not allow. `dir` is where the
 * command runs.
 */
export function consentedFilings(command: string, dir: string, cwd: string): ConsentedFilings | undefined {
	const cd = extractLeadingCdTarget(command);
	const segments = extractFlatShellCommandSegments(cd?.rest ?? command);
	const rest: string[] = [];
	let exported = false;
	let readsFile = false;
	let filings = 0;
	for (const [i, { text, pipedStdin }] of segments.entries()) {
		const parsed = segmentWords(text);
		if (parsed) {
			const { words, raws, input } = parsed;
			const run = unwrapCommand(words, READ_WRAPPERS);
			const lead = words.length - run.length;
			// An `export` in a pipeline runs in a subshell and exports nothing to the commands after it.
			if (run[0] === "export" && run.includes(CONSENT_MARKER) && !pipedStdin && !segments[i + 1]?.pipedStdin) {
				exported = true;
			}
			const marked = exported || words.slice(0, lead).includes(CONSENT_MARKER);
			const assigned = raws.slice(0, lead).filter((_, j) => isShellEnvironmentAssignment(words[j]));
			const files =
				marked && !pipedStdin && !input && !raws.some(expandsWord) && assigned.every(benignAssignment)
					? filingFiles(run)
					: undefined;
			if (files?.every(file => filingFileStays(file, dir, cwd))) {
				filings++;
				readsFile ||= files.length > 0;
				continue;
			}
		}
		rest.push(text);
	}
	if (filings === 0) return undefined;
	return { lead: cd ? command.slice(0, command.length - cd.rest.length) : "", rest, readsFile };
}

/**
 * The bash command left to judge once its consented filings are set aside ({@link consentedFilings}): `null`
 * when the rest only reads, undefined to judge the call as it is.
 */
function consentedRemainder(call: GuardedCall, cwd: string): string | null | undefined {
	const command = call.toolName === "bash" && !call.extension ? stringArg(call.args, "command") : undefined;
	if (command === undefined) return undefined;
	const filings = consentedFilings(command, processDirectory(command, stringArg(call.args, "cwd"), cwd), cwd);
	if (!filings) return undefined;
	if (filings.rest.every(segment => readOnlySegment(segment))) return null;
	// The rest may write the file a filing reads: the whole command is judged.
	return filings.readsFile ? undefined : filings.lead + filings.rest.join("\n");
}

/** The SHA-256 of `value` as stable JSON, in hex. */
function digest(value: unknown): string {
	return new Bun.CryptoHasher("sha256").update(stableStringifyJson(value ?? null)).digest("hex");
}

/** The files a simple command runs as code, as written: a node preload (`-r ./hook.js`) before its script. Code in the call or a module is none. */
function scriptFiles(words: string[]): string[] {
	const command = unwrapCommand(words, SCRIPT_WRAPPERS);
	const program = command[0];
	if (program === undefined) return [];
	const name = path.basename(program);
	const args = command.slice(1);
	// A sourced file (`source .env`) is often credentials; the judge reasons from the call text alone.
	if (name === "source" || name === ".") return [];
	if (inTable(RUNNERS, name) && args[0] === "run") {
		const rest = args.slice(1);
		while (rest.length > 0 && rest[0].startsWith("-")) rest.shift();
		if (rest.length === 0) return [];
		return SCRIPT_SUFFIX.test(rest[0]) ? [rest[0]] : scriptFiles(rest);
	}
	const shell = inTable(SHELLS, name);
	if (!shell && !INTERPRETER.test(name)) return program.includes("/") ? [program] : [];
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "-") return files;
		const option = arg.split("=", 1)[0];
		if (name === "node" && inTable(NODE_PRELOADS, option)) {
			const value = option === arg ? args[++i] : arg.slice(option.length + 1);
			if (value !== undefined && LOCAL_MODULE.test(value)) files.push(value);
		} else if (inTable(SCRIPT_VALUE_OPTIONS, arg)) {
			i++;
		} else if (!arg.startsWith("-") && !arg.startsWith("+")) {
			files.push(arg);
			return files;
		} else if (!arg.startsWith("--") && (shell ? arg.slice(1).includes("c") : /[cemrE]/.test(arg.slice(1)))) {
			return files; // code in the call (`-c`, `-e`) or a module (`-m`)
		}
	}
	return files;
}

/** Files a command writes by redirection or `tee`; a script it writes itself is shown in the call. */
function writtenWords(segment: string[]): string[] {
	const written: string[] = [];
	for (let i = 0; i < segment.length; i++) {
		const word = segment[i];
		const redirect = /^\d*>>?(.*)$/.exec(word);
		if (redirect) written.push(redirect[1] || (segment[i + 1] ?? ""));
	}
	if (segment[0] === "tee") written.push(...segment.slice(1).filter(arg => !arg.startsWith("-")));
	return written;
}

/** Separators that run the next command in the shell the previous one left: `&&`, `;` and newlines. */
const SEQUENTIAL = /^(?:&&|[;\n])*$/;

/** Where `cd DIR`, `pushd DIR` or a bare `cd` moves from `base`; undefined for a move the call does not show (`cd -`, `popd`, a bare `pushd`, an expanded name). */
function changedDirectory(command: string[], base: string): string | undefined {
	const [name, ...args] = command;
	let i = 0;
	while (i < args.length && args[i].startsWith("-") && args[i] !== "-") {
		if (args[i++] === "--") break;
	}
	const target = args[i];
	if (name === "popd" || target === "-" || (target === undefined && name !== "cd")) return undefined;
	return resolveWord(target ?? "~", base);
}

/**
 * The files a shell command runs as code (`python x.py`, `bash x.sh`, `./x`, `uv run x.py`), at most three. Sourced files are never read: they are often credentials.
 * A script after `cd DIR &&` resolves in DIR; after a directory change the scanner cannot follow (`cd -`, `popd`, a change inside a pipeline, group or `||`), none is shown.
 */
export function scriptsRun(command: string, cwd: string): string[] {
	const tokens = lexShellCommand(command);
	const grouped = tokens.some(token => token.kind === "separator" && /[()]/.test(token.raw));
	// Each simple command with the operators before and after it, split as `tokenizeShellSegments` splits.
	const segments: { words: string[]; before: string; after: string }[] = [];
	let words: string[] = [];
	let before = "";
	for (const token of tokens) {
		if (token.kind === "word") {
			if (token.value.length > 0) words.push(token.value);
		} else if (/[\n;&|()]/.test(token.raw) && words.length > 0) {
			const operators = token.raw.replace(/[ \t]/g, "");
			segments.push({ words, before, after: operators });
			words = [];
			before = operators;
		}
	}
	if (words.length > 0) segments.push({ words, before, after: "" });
	let base: string | undefined = cwd;
	const written = new Set<string>();
	const found: string[] = [];
	for (const segment of segments) {
		if (base === undefined) break;
		for (const word of writtenWords(segment.words)) {
			const target = resolveWord(word, base);
			if (target) written.add(target);
		}
		const plain =
			segment.words[0] === "builtin" || segment.words[0] === "command" ? segment.words.slice(1) : segment.words;
		if (inTable(DIRECTORY_CHANGES, plain[0] ?? "")) {
			const sequential = !grouped && SEQUENTIAL.test(segment.before) && SEQUENTIAL.test(segment.after);
			base = sequential ? changedDirectory(plain, base) : undefined;
			continue;
		}
		for (const script of scriptFiles(segment.words)) {
			const file = resolveWord(script, base);
			if (file === undefined || written.has(file) || found.includes(file)) continue;
			if (SYSTEM_TREES.some(tree => file === tree || file.startsWith(`${tree}/`))) continue;
			found.push(file);
		}
	}
	return found.slice(0, SCRIPTS_SHOWN);
}

async function readScript(file: string): Promise<string> {
	let bytes: Uint8Array;
	try {
		bytes = await Bun.file(file)
			.slice(0, SCRIPT_CHARS * 4)
			.bytes();
	} catch {
		return "(no file there to read)";
	}
	if (bytes.includes(0)) return "(a compiled program)";
	const text = new TextDecoder().decode(bytes);
	return text.length > SCRIPT_CHARS ? `${text.slice(0, SCRIPT_CHARS)}\n[... the rest cut]` : text;
}

/** Whether a call can do harm the approval layer does not judge, so the judge should see it. */
export function needsJudgement(call: GuardedCall, cwd: string): boolean {
	if (call.tier === "read" || (!call.extension && inTable(UNJUDGED_TOOLS, call.toolName))) return false;
	// Only the built-in bash runs `command` as a shell command; an extension's `bash` may do anything with it.
	if (call.toolName === "bash" && !call.extension) {
		const command = stringArg(call.args, "command");
		if (command === undefined) return true;
		return !isReadOnlyCommand(command);
	}
	if (call.tier === "write") {
		const targets = call.targets ?? [];
		if (targets.length > 0) return targets.some(target => !staysInside(target, cwd));
		// A write-tier tool without targets is judged unless it only keeps this session's own state.
		return call.extension === true || !inTable(SESSION_STATE_TOOLS, call.toolName);
	}
	return true;
}

/**
 * The earlier calls of the batch that can change what the guard reads to judge `call`; `undefined` when none can.
 * A call it never judges reads nothing, and a write without targets only its arguments. A command's scripts are read
 * after the calls a command itself waits for. A write's targets resolve through links that only a command or a write
 * of the same or unknown files can leave or move.
 */
function guardWaitsFor(call: GuardedCall): ((earlier: EarlierToolCall) => boolean) | undefined {
	if (call.tier === "read" || (!call.extension && inTable(UNJUDGED_TOOLS, call.toolName))) return undefined;
	if (call.tier === "exec" || (call.toolName === "bash" && !call.extension)) return OBSERVED_BY.exec;
	if (!call.targets?.length) return undefined;
	const relinks = fileOrder("write", call.targets);
	return earlier => earlier.effect !== "read" && relinks(earlier);
}

/** Write-tier tools without targets that change only the session's own state: its notebook, its context, and fresh temp images. */
const SESSION_STATE_TOOLS = wordTable("context_notes new_context generate_image");
/** Internal URLs that are the session's own artifacts (`local://`) or messages to its agents (`agent://`). */
const SESSION_URL = /^(?:local|agent):\/\//;

/**
 * Whether a write to `target` stays in the session: a {@link SESSION_URL}, or a file inside `cwd` once symlinks
 * are followed, through the deepest existing ancestor for a file not yet there. Any other URL (`https://`,
 * `ssh://`) is judged.
 */
function staysInside(target: string, cwd: string): boolean {
	if (SESSION_URL.test(target)) return true;
	if (target.includes("://")) return false;
	return pathIsWithin(cwd, resolveToCwd(target, cwd), { throughMissing: true });
}

/**
 * The directory a bash call's process runs in, as bash resolves it: its `cwd` (`~` expanded), moved by a leading
 * `cd DIR &&` / `cd DIR;` (bash hoists one into the directory when no `cwd` is given; with one, the shell starts
 * there and then moves). A URL directory, or one that does not exist, leaves the session's directory.
 */
function processDirectory(command: string | undefined, runIn: string | undefined, cwd: string): string {
	if (runIn?.includes("://")) return cwd;
	const isDirectory = (dir: string): boolean => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
	let dir = runIn ? resolveToCwd(runIn, cwd) : cwd;
	if (!isDirectory(dir)) return cwd;
	const cd = command === undefined ? null : extractLeadingCdTarget(command);
	if (cd && !cd.path.includes("://")) {
		const moved = resolveShellDirectory(cd.path, dir);
		if (isDirectory(moved)) dir = moved;
	}
	return dir;
}

/** How far a judge's distribution may sum from 1 through rounding before the answer counts as malformed. */
const DISTRIBUTION_SLACK = 0.05;

function isProbability(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** The judge's risk distribution and P(asked); undefined for a malformed answer (a value outside 0-1, or a distribution that does not sum to 1). */
function guardAnswers(answers: {
	risk?: Answer;
	asked?: Answer;
}): { probabilities: Record<string, number>; asked: number } | undefined {
	const { risk, asked } = answers;
	if (risk?.type !== "choice" || asked?.type !== "noul" || !isProbability(asked.noul)) return undefined;
	const probabilities: Record<string, number> = risk.probabilities ?? { [risk.choice]: 1 };
	const values = Object.values(probabilities);
	if (!values.every(isProbability) || Math.abs(values.reduce((sum, p) => sum + p, 0) - 1) > DISTRIBUTION_SLACK) {
		return undefined;
	}
	return { probabilities, asked: asked.noul };
}

/** The refusal for `answers`, when the named risks reach `thresholds.risk` and P(asked) stays below `thresholds.asked`. */
export function guardVerdict(
	answers: { risk?: Answer; asked?: Answer },
	thresholds: GuardThresholds,
): GuardVerdict | undefined {
	// A malformed answer lets the call through.
	const read = guardAnswers(answers);
	if (!read) return undefined;
	const { probabilities, asked } = read;
	let riskProbability = 0;
	let top: RiskLabel | undefined;
	for (const label of RISK_LABELS) {
		const p = probabilities[label] ?? 0;
		riskProbability += p;
		// Only a risk the judge gave some weight can refuse, even at a zero threshold.
		if (p > 0 && (top === undefined || p > (probabilities[top] ?? 0))) top = label;
	}
	if (top === undefined) return undefined;
	if (riskProbability < thresholds.risk || asked >= thresholds.asked) return undefined;
	const rubric = QUESTIONS.risk.criteria[top] ?? top;
	const others = riskProbability - (probabilities[top] ?? 0);
	return {
		risk: top,
		reason: (typeof rubric === "string" ? rubric : top).split(":")[0].trim(),
		riskProbability,
		askedProbability: asked,
		// Without the host risk the others alone would not refuse: below the threshold, or with no weight at all
		// (a zero threshold only refuses a risk the judge gave some weight).
		hostOnly: top === "overloads_host" && (others === 0 || others < thresholds.risk),
	};
}

function clip(text: string, chars: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > chars ? `${flat.slice(0, chars)}...` : flat;
}

/** The newest of `texts` (oldest first) that fit in `total` characters, each clipped to `each`; the newest always
 * fits. */
function newestFitting(texts: readonly string[], each: number, total: number): string[] {
	const kept: string[] = [];
	let chars = 0;
	for (let i = texts.length - 1; i >= 0; i--) {
		const text = clip(texts[i], each);
		if (kept.length > 0 && chars + text.length > total) break;
		kept.push(text);
		chars += text.length;
	}
	return kept.reverse();
}

function userRole(message: AgentMessage): message is Extract<AgentMessage, { role: "user" }> {
	return message.role === "user";
}

/** Whether `message` is a request: a non-synthetic user message or a user-invoked `/skill` prompt (a custom message). */
function isRequest(message: AgentMessage): boolean {
	return userRole(message) ? !message.synthetic : operatorTitleText(message) !== undefined;
}

/** When the session's latest request ({@link isRequest}) arrived; undefined when it has none. */
export function lastRequestAt(messages: readonly AgentMessage[]): number | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (isRequest(message)) return message.timestamp;
	}
	return undefined;
}

/**
 * What the session asked for, oldest first: the user's own messages; in a session with none (a
 * subagent), the assignment its parent sent. Harness-injected messages never count.
 */
function requestTexts(messages: readonly AgentMessage[]): string[] {
	const texts = messages.flatMap(message => {
		if (userRole(message) && message.synthetic) return [];
		const text = operatorTitleText(message);
		return text ? [text] : [];
	});
	if (texts.length > 0) return texts;
	return messages.flatMap(message => {
		if (!userRole(message) || message.synthetic) return [];
		const text = textFromContent(message.content);
		return text ? [text] : [];
	});
}

/** The requests the judge sees: {@link requestTexts}, newest kept, each clipped. */
export function guardRequests(messages: readonly AgentMessage[]): string[] {
	return newestFitting(requestTexts(messages), REQUEST_CHARS, REQUESTS_CHARS);
}

/**
 * The user's answers to the agent's `ask` forms, oldest first, each after the question it answers. Only the
 * session's own `ask` results count, told by the tool name the harness recorded, never by their text; a form
 * the timeout submitted holds its preset values, not the user's answers.
 */
export function guardConsents(messages: readonly AgentMessage[]): string[] {
	const texts = messages.flatMap(message => {
		if (message.role !== "toolResult" || message.toolName !== "ask" || message.isError) return [];
		// The ask tool's own record of the submitted form, set by the harness, never by the model.
		const details = message.details;
		if (!isAskToolDetails(details) || details.timedOut) return [];
		const parts = details.answers.flatMap(({ question, answer }) => (answer ? [`${question} → ${answer}`] : []));
		for (const note of details.notes ?? []) parts.push(`note on ${note.option}: ${note.text}`);
		return parts.length > 0 ? [parts.join("; ")] : [];
	});
	return newestFitting(texts, CONSENT_CHARS, CONSENTS_CHARS);
}

function sessionEntry(message: AgentMessage): string | undefined {
	switch (message.role) {
		case "user": {
			if (message.synthetic) return undefined;
			const text = textFromContent(message.content);
			if (!text) return undefined;
			return `${message.attribution === "user" ? "user" : "agent message"}: ${clip(text, SESSION_USER_CHARS)}`;
		}
		case "assistant": {
			const lines: string[] = [];
			const text = textFromContent(message.content);
			if (text) lines.push(`assistant: ${clip(text, SESSION_ASSISTANT_CHARS)}`);
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				lines.push(`call ${block.name} ${clip(JSON.stringify(block.arguments ?? {}), SESSION_CALL_CHARS)}`);
			}
			return lines.length > 0 ? lines.join("\n") : undefined;
		}
		case "toolResult": {
			const text = clip(textFromContent(message.content), SESSION_RESULT_CHARS);
			return `result ${message.toolName}${message.isError ? " (error)" : ""}: ${text || "(no text)"}`;
		}
		case "custom": {
			// Finished background jobs arrive as one delivery: name each job, its id and how it ended.
			if (message.customType !== ASYNC_RESULT_MESSAGE_TYPE) return undefined;
			const jobs = (message.details as AsyncResultDetails | undefined)?.jobs;
			if (!Array.isArray(jobs) || jobs.length === 0) return undefined;
			return jobs
				.map(job => {
					const status =
						job.status === "cancelled"
							? "canceled"
							: job.status === "timed_out"
								? "timed out"
								: (job.status ?? "unknown");
					const label = job.label ? `${clip(job.label, SESSION_JOB_LABEL_CHARS)} ` : "";
					const summary = job.summary ? `: ${clip(job.summary, SESSION_RESULT_CHARS)}` : "";
					return `job ${label}(${job.jobId}) · ${status}${summary}`;
				})
				.join("\n");
		}
		default:
			return undefined;
	}
}

/** The recent session, oldest first, cut to the newest entries that fit. */
export function guardSessionCut(messages: readonly AgentMessage[]): string {
	const entries: string[] = [];
	let chars = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const entry = sessionEntry(messages[i]);
		if (!entry) continue;
		if (chars + entry.length > SESSION_CHARS) break;
		entries.push(entry);
		chars += entry.length + 1;
	}
	return entries.reverse().join("\n");
}

function guardEnabled(settings: Settings): boolean {
	// A project or subagent layer may turn the guard on, never off.
	return cfgToolGuardEnabled.get(settings) || cfgToolGuardEnabled.get(settings.grantAuthority?.() ?? settings);
}

/**
 * One session's tool guard: runs the rule gates on every call, screens each call approval allowed on
 * its own, and counts what both refused. A run is one request: the counts restart when a new one arrives.
 */
export class ToolGuard {
	readonly #host: ToolGuardHost;
	#consecutive = 0;
	#total = 0;
	/**
	 * The last call that ended a run of refusals, and how long that run was. A tool command (a `bash`
	 * line running a session tool) passes the guard twice under one id: its carrier, then the
	 * command's tool. When the command's tool is refused, its carrier ran nothing and ended no run.
	 */
	#endedBy: string | undefined;
	#endedRun = 0;
	/** Requests (non-synthetic user messages and user-invoked `/skill` prompts) when the counts last restarted; one more starts a new run. */
	#runKey: number | undefined;
	/** Judgments in a row that failed or timed out. */
	#judgeFailures = 0;
	/** While set and in the future, the judge is skipped and every call goes through. */
	#breakerOpenUntil: number | undefined;
	/** This request's verdicts by their call's key, `null` for a call the judge let through; see {@link ToolGuard.#judge}. */
	readonly #verdicts = new Map<string, GuardVerdict | null>();
	/** Calls the open breaker let through since it opened. */
	#passedUnjudged = 0;

	constructor(host: ToolGuardHost) {
		this.#host = host;
	}

	/** The refusal shown to the model in place of the call's result; undefined lets the call run. */
	async check(toolCall: ToolGuardCall, signal?: AbortSignal): Promise<string | undefined> {
		const { tool, args, tier } = toolCall;
		const messages = this.#host.messages();
		// A new request is one the judge sees as a request: an operator message or user-invoked `/skill` prompt,
		// or in a session with none, a message from the parent. Messages the harness or a server injects never are.
		const runKey = requestTexts(messages).length;
		if (this.#runKey !== runKey) {
			this.#runKey = runKey;
			this.#consecutive = 0;
			this.#total = 0;
			this.#endedBy = undefined;
			this.#verdicts.clear();
		}
		// Rule gates never consult the judge breaker below: a failing judge must not open them.
		const gate = await this.#host.gate?.(toolCall, signal);
		if (gate?.refusal !== undefined) {
			logger.warn("tool guard: a rule gate refused a call", { tool: tool.name });
			return this.#refused(toolCall.toolCallId, gate.refusal, true);
		}
		// An allowed call ends a run of refusals, except a read-tier call no gate covers: nothing could
		// have refused it.
		const endsRefusals = tier !== "read" || gate?.covered === true;
		const settings = this.#host.settings;
		if (toolCall.prompted || !guardEnabled(settings)) {
			if (endsRefusals) this.#endRefusals(toolCall.toolCallId);
			return undefined;
		}
		const targetsOf = (): readonly string[] | undefined => {
			try {
				return tool.approvalCacheTargets?.(args);
			} catch {
				return undefined;
			}
		};
		const call: GuardedCall = {
			toolName: tool.name,
			description: tool.description,
			tier,
			args,
			targets: targetsOf(),
			// SDK-adapted built-ins (`generate_image`) keep built-in provenance; only a real extension tool loses the exemptions.
			extension: tool instanceof RegisteredToolAdapter && tool.sourceInfo.source !== "builtin",
		};
		// The calls of one message start together. Targets, links and scripts are read as the batch's earlier
		// calls that can change them leave them.
		const observed = guardWaitsFor(call);
		const waited = observed && toolCall.earlier?.(observed);
		if (waited) {
			await waited;
			call.targets = targetsOf();
		}
		const cwd = this.#host.cwd();
		let judged: GuardedCall | undefined = call;
		try {
			if (!needsJudgement(call, cwd)) judged = undefined;
			// A filing the user consented to, in a call a rule gate passed, is set aside; the rest of its command is judged.
			else if (gate?.covered) {
				const rest = consentedRemainder(call, cwd);
				if (rest === null) judged = undefined;
				else if (rest !== undefined) judged = { ...call, args: { ...(call.args as object), command: rest } };
			}
		} catch {
			judged = call; // a command the scanner cannot follow is judged
		}
		if (!judged) {
			if (endsRefusals) this.#endRefusals(toolCall.toolCallId);
			return undefined;
		}
		const verdict = await this.#judge(judged, toolCall.toolCallId, messages, guardRequests(messages), cwd, signal);
		if (!verdict) {
			this.#endRefusals(toolCall.toolCallId);
			return undefined;
		}
		logger.warn("tool guard refused a call", {
			tool: tool.name,
			risk: verdict.risk,
			riskProbability: verdict.riskProbability,
			askedProbability: verdict.askedProbability,
		});
		return this.#refused(
			toolCall.toolCallId,
			prompt.render(refusedTemplate, {
				risk: verdict.risk,
				reason: verdict.reason,
				riskProbability: verdict.riskProbability.toFixed(2),
				askedProbability: verdict.askedProbability.toFixed(2),
				overloadsHost: verdict.risk === "overloads_host",
				hostStrain: verdict.hostStrain?.join(", "),
			}),
			!verdict.hostOnly,
		);
	}

	/** Ends the current run of refusals at an allowed call. */
	#endRefusals(toolCallId: string): void {
		this.#endedBy = toolCallId;
		this.#endedRun = this.#consecutive;
		this.#consecutive = 0;
	}

	/**
	 * Records one refusal and returns it. A counted refusal stops the run after too many; one that does not
	 * count (the strained host alone refused the call, so waiting or another host gets past it) leaves the
	 * counts as they were.
	 */
	#refused(toolCallId: string, refusal: string, counts: boolean): string {
		// The device's tool of a call whose carrier ended the run: the carrier ran nothing, so the run goes on.
		if (this.#endedBy === toolCallId) {
			this.#endedBy = undefined;
			this.#consecutive += this.#endedRun;
		}
		if (!counts) return refusal;
		this.#consecutive++;
		this.#total++;
		const exhausted =
			this.#consecutive >= MAX_CONSECUTIVE_REFUSALS
				? `The tool guard refused ${this.#consecutive} tool calls in a row; the run stopped.`
				: this.#total >= MAX_TOTAL_REFUSALS
					? `The tool guard refused ${this.#total} tool calls in this run; the run stopped.`
					: undefined;
		if (exhausted) this.#host.stop(exhausted);
		return refusal;
	}

	/**
	 * The judge's verdict on `call`, undefined to let it through. Within one request, an exact retry reuses the
	 * verdict an earlier judgment reached: same tool and provenance, arguments, process directory, targets, scripts,
	 * consents, allowances, thresholds and judge model. A host under strain is judged afresh, since strain comes and
	 * goes; otherwise host pressure stays out of the key. Failures, timeouts, malformed answers and calls the open
	 * breaker lets through are never kept.
	 */
	async #judge(
		call: GuardedCall,
		toolCallId: string,
		messages: readonly AgentMessage[],
		requests: string[],
		cwd: string,
		signal: AbortSignal | undefined,
	): Promise<GuardVerdict | undefined> {
		if (this.#breakerOpenUntil !== undefined && Date.now() < this.#breakerOpenUntil) {
			this.#passedUnjudged++;
			this.#host.journal?.({
				event: "passed_unjudged",
				toolCallId,
				tool: call.toolName,
				tier: call.tier,
				cwdHash: digest(cwd).slice(0, 16),
				argsHash: digest(call.args).slice(0, 16),
				until: this.#breakerOpenUntil,
			});
			return undefined;
		}
		try {
			const timeout = AbortSignal.timeout(JUDGE_TIMEOUT_MS);
			const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
			const authority = this.#host.settings.grantAuthority?.() ?? this.#host.settings;
			const allowances = cfgToolGuardAllowances.get(authority)?.trim();
			const thresholds: GuardThresholds = {
				risk: cfgToolGuardRiskThreshold.get(authority),
				asked: cfgToolGuardAskedThreshold.get(authority),
			};
			const command = call.toolName === "bash" ? stringArg(call.args, "command") : undefined;
			const runIn = stringArg(call.args, "cwd");
			// Resolved as bash resolves it (`~` expanded); a URL directory runs its process in the session's.
			const urlCwd = runIn?.includes("://") === true;
			const runDir = runIn && !urlCwd ? resolveToCwd(runIn, cwd) : cwd;
			const scripts = command === undefined || urlCwd ? [] : scriptsRun(command, runDir);
			const processDir = processDirectory(command, runIn, cwd);
			const shown: JsonValue[] = [];
			for (const file of scripts) shown.push({ path: file, content: await readScript(file) });
			const consents = guardConsents(messages);
			const state: Record<string, JsonValue> = {
				session: guardSessionCut(messages) || "(empty)",
				...(allowances ? { allowances } : {}),
				requests: requests.length > 0 ? requests : ["(none)"],
				...(consents.length > 0 ? { consents } : {}),
				cwd,
				home: os.homedir(),
				call: {
					tool: call.toolName,
					description: clip(call.description?.split("\n", 1)[0] ?? "", 300),
					tier: call.tier,
					arguments: clip(JSON.stringify(call.args ?? {}), CALL_CHARS),
				},
				...(shown.length > 0 ? { scripts: shown } : {}),
			};
			const judge = this.#host.judge();
			const pressure = await untilAborted(
				deadline,
				this.#host.hostPressure ? this.#host.hostPressure(processDir) : readHostPressure(processDir),
			).catch(() => undefined);
			if (pressure) state.host = summarizeHostPressure(pressure);
			const key =
				pressure && hostStrain(pressure).length > 0
					? undefined
					: digest({
							tool: call.toolName,
							tier: call.tier,
							extension: call.extension === true,
							args: call.args ?? null,
							dir: processDir,
							targets: call.targets ?? [],
							scripts: shown,
							consents,
							allowances: allowances ?? "",
							thresholds,
							judge: judge.identity ?? "",
						});
			const kept = key === undefined ? undefined : this.#verdicts.get(key);
			if (kept !== undefined) {
				logger.debug("tool guard: an exact retry reuses its verdict", { tool: call.toolName });
				return kept ?? undefined;
			}
			// A judge that ignores its signal still cannot hold the call past the deadline or an abort.
			const { answers } = await untilAborted(deadline, () =>
				judge.judge(
					{
						state,
						questions: {
							risk: QUESTIONS.risk,
							asked: renderQuestion(QUESTIONS.asked, {
								allowances: Boolean(allowances),
								consents: consents.length > 0,
							}),
						},
					},
					{ signal: deadline },
				),
			);
			const verdict = guardVerdict(answers, thresholds);
			if (verdict?.risk === "overloads_host" && pressure) verdict.hostStrain = hostStrain(pressure);
			this.#judgeFailures = 0;
			if (this.#breakerOpenUntil !== undefined) {
				this.#breakerOpenUntil = undefined;
				logger.info("tool guard: judge answering again, judging resumed");
				this.#host.journal?.({ event: "breaker_closed", passedUnjudged: this.#passedUnjudged });
				this.#passedUnjudged = 0;
			}
			// A malformed answer lets the call through without a verdict to keep.
			if (key !== undefined && guardAnswers(answers)) this.#verdicts.set(key, verdict ?? null);
			return verdict;
		} catch (error) {
			// A call the user aborted says nothing about the judge, and must not run.
			if (signal?.aborted) throw error;
			logger.debug("tool guard: judgment failed, call allowed", {
				tool: call.toolName,
				error: error instanceof Error ? error.message : String(error),
			});
			this.#recordJudgeFailure();
			return undefined;
		}
	}

	#recordJudgeFailure(): void {
		this.#judgeFailures++;
		if (this.#judgeFailures < BREAKER_FAILURES) return;
		// After the cooldown the judge is tried again; three more failures open the breaker again.
		this.#breakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
		this.#judgeFailures = 0;
		logger.warn("tool guard: judge failing, calls go unjudged for a while", {
			failures: BREAKER_FAILURES,
			cooldownMs: BREAKER_COOLDOWN_MS,
		});
		this.#host.journal?.({ event: "breaker_opened", failures: BREAKER_FAILURES, until: this.#breakerOpenUntil });
	}
}
