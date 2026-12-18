/**
 * Sandboxed Lean 4 check for a worker-submitted proof artifact.
 *
 * The artifact is one proposition plus one proof term. Both are screened
 * lexically, wrapped in a theorem whose name carries a fresh nonce, and
 * elaborated by `lean --json --stdin` inside an operator-pinned, offline,
 * unprivileged container. Success requires Lean's own `#print axioms` report
 * for that nonce name, positioned on the line this module wrote, listing only
 * the standard axioms. Nothing the submission prints can satisfy that.
 */
import { randomBytes } from "node:crypto";
import { $which, isRecord, ptree } from "@oh-my-pi/pi-utils";

export interface LeanProofArtifact {
	statement: string;
	proof: string;
}

/** Test seam; production callers pass nothing. */
export interface LeanProofCheckOptions {
	/** Docker CLI path; defaults to `docker` resolved from absolute PATH entries. */
	docker?: string;
	timeoutMs?: number;
}

/** Operator-provided, digest-pinned image whose entrypoint can be replaced by `lean`. */
export const LEAN4_IMAGE_ENV = "OMP_LEAN4_IMAGE";
export const LEAN_STATEMENT_MAX_CHARS = 4096;
export const LEAN_PROOF_MAX_CHARS = 16384;
const DEFAULT_TIMEOUT_MS = 60_000;
const CLEANUP_TIMEOUT_MS = 15_000;
const MAX_DIAGNOSTIC_CHARS = 400;

const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const REGISTRY = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?";
const IMAGE_DIGEST_REF = new RegExp(`^(?:${REGISTRY}/)?${COMPONENT}(?:/${COMPONENT})*@sha256:[a-f0-9]{64}$`);

const ALLOWED_AXIOMS: Record<string, true> = { propext: true, "Classical.choice": true, "Quot.sound": true };

/** Docker CLI needs these to reach its daemon; nothing else from the host env is forwarded. */
const DOCKER_ENV_KEYS = [
	"PATH",
	"HOME",
	"XDG_RUNTIME_DIR",
	"DOCKER_HOST",
	"DOCKER_CONTEXT",
	"DOCKER_CONFIG",
	"DOCKER_CERT_PATH",
	"DOCKER_TLS_VERIFY",
] as const;

/**
 * Identifier components that open commands, metaprogramming, file access,
 * code execution, trust escapes, or diagnostics output. Matching is per
 * dotted component, so `Foo.sorry` is refused as well.
 */
const FORBIDDEN_WORDS: Record<string, true> = {
	import: true,
	open: true,
	export: true,
	namespace: true,
	section: true,
	end: true,
	universe: true,
	variable: true,
	set_option: true,
	theorem: true,
	lemma: true,
	def: true,
	example: true,
	abbrev: true,
	instance: true,
	axiom: true,
	axioms: true,
	opaque: true,
	structure: true,
	class: true,
	inductive: true,
	coinductive: true,
	mutual: true,
	where: true,
	deriving: true,
	attribute: true,
	notation: true,
	infix: true,
	infixl: true,
	infixr: true,
	prefix: true,
	postfix: true,
	initialize: true,
	builtin_initialize: true,
	declare_syntax_cat: true,
	register_option: true,
	sorry: true,
	admit: true,
	stop: true,
	native_decide: true,
	include_str: true,
	implemented_by: true,
	extern: true,
	partial: true,
	private: true,
	protected: true,
	noncomputable: true,
	local: true,
	scoped: true,
	omit: true,
	include: true,
	eval: true,
	print: true,
	check: true,
	reduce: true,
	exit: true,
	synth: true,
	trace: true,
	trace_state: true,
	seal: true,
	unseal: true,
	by_elab: true,
	Lean: true,
	IO: true,
};
const FORBIDDEN_PREFIXES = ["unsafe", "run_", "elab", "macro", "syntax", "dbg_", "native_"];

const IDENTIFIER = /[\p{L}_][\p{L}\p{N}_'!?]*(?:\.[\p{L}_][\p{L}\p{N}_'!?]*)*/gu;
const IDENTIFIER_CHAR = /[\p{L}\p{N}_'!?]/u;
// Controls (tab included), DEL/C1, line/paragraph separators and bidi overrides.
const FORBIDDEN_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/u;
// Strings, quotations, escaped names, commands/array literals, attributes, comments.
const FORBIDDEN_SEQUENCES = ['"', "`", "«", "»", "#", "@[", "--", "/-", "-/"] as const;
const BRACKETS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "⟨": "⟩", "⦃": "⦄", "⟦": "⟧" };
const CLOSERS: Record<string, true> = { ")": true, "]": true, "}": true, "⟩": true, "⦄": true, "⟧": true };

function rejectInput(field: string, reason: string): never {
	throw new Error(`Lean proof rejected: leanProof.${field} ${reason}.`);
}

function screen(field: "statement" | "proof", value: unknown, maxChars: number): string {
	if (typeof value !== "string" || value.trim() === "") rejectInput(field, "must be a nonblank string");
	if (value.length > maxChars) rejectInput(field, `exceeds ${maxChars} characters`);
	if (FORBIDDEN_CONTROL.test(value)) rejectInput(field, "contains control, tab, or bidirectional characters");
	for (const sequence of FORBIDDEN_SEQUENCES) {
		if (value.includes(sequence)) rejectInput(field, `contains forbidden syntax ${JSON.stringify(sequence)}`);
	}
	const stack: string[] = [];
	let previous = "";
	for (const ch of value) {
		// Primes may only continue an identifier (`n'`); char literals could hide brackets.
		if (ch === "'" && !IDENTIFIER_CHAR.test(previous)) rejectInput(field, "contains a character literal");
		// `name%` is the shape of special elaborators such as `decl_name%`.
		if (ch === "%" && IDENTIFIER_CHAR.test(previous)) rejectInput(field, "contains a `%` elaborator");
		const closer = BRACKETS[ch];
		if (closer) stack.push(closer);
		else if (Object.hasOwn(CLOSERS, ch) && stack.pop() !== ch) rejectInput(field, "has unbalanced brackets");
		previous = ch;
	}
	if (stack.length > 0) rejectInput(field, "has unbalanced brackets");
	for (const [identifier] of value.matchAll(IDENTIFIER)) {
		for (const component of identifier.split(".")) {
			const forbidden =
				Object.hasOwn(FORBIDDEN_WORDS, component) ||
				FORBIDDEN_PREFIXES.some(prefix => component.startsWith(prefix));
			if (forbidden) rejectInput(field, `uses forbidden word ${JSON.stringify(component)}`);
		}
	}
	return value;
}

function resolveImage(): string {
	const image = process.env[LEAN4_IMAGE_ENV]?.trim();
	if (!image) {
		throw new Error(
			`Lean proof check unavailable: set ${LEAN4_IMAGE_ENV} to a local Lean 4 image pinned as sha256:<64 hex> or repository@sha256:<64 hex>.`,
		);
	}
	if (!IMAGE_ID.test(image) && !IMAGE_DIGEST_REF.test(image)) {
		throw new Error(
			`Lean proof check unavailable: ${LEAN4_IMAGE_ENV} must be an immutable sha256:<64 hex> image ID or repository@sha256:<64 hex> digest reference; tags are not accepted.`,
		);
	}
	return image;
}

function dockerEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of DOCKER_ENV_KEYS) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

function clip(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > MAX_DIAGNOSTIC_CHARS ? `${flat.slice(0, MAX_DIAGNOSTIC_CHARS)}...` : flat;
}

interface LeanSource {
	text: string;
	name: string;
	reportLine: number;
}

function buildSource(statement: string, proof: string): LeanSource {
	const name = `ompClaim_${randomBytes(16).toString("hex")}`;
	const lines = [
		"set_option autoImplicit false",
		`theorem ${name} : (`,
		...statement.split("\n"),
		") := (",
		...proof.split("\n"),
		")",
		`#print axioms ${name}`,
	];
	return { text: `${lines.join("\n")}\n`, name, reportLine: lines.length };
}

interface LeanMessage {
	severity: string;
	line: number | undefined;
	data: string;
}

function parseMessages(stdout: string): LeanMessage[] {
	const messages: LeanMessage[] = [];
	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			throw new Error(`Lean proof check failed: unexpected non-JSON Lean output: ${clip(line)}`);
		}
		if (!isRecord(parsed) || typeof parsed.severity !== "string" || typeof parsed.data !== "string") {
			throw new Error(`Lean proof check failed: unexpected Lean message shape: ${clip(line)}`);
		}
		const pos = parsed.pos;
		const lineNumber = isRecord(pos) && typeof pos.line === "number" ? pos.line : undefined;
		messages.push({ severity: parsed.severity, line: lineNumber, data: parsed.data });
	}
	return messages;
}

/** Accepts only Lean's own axiom report for the nonce theorem, on the line this module wrote. */
function verifyReport(stdout: string, source: LeanSource): void {
	const messages = parseMessages(stdout);
	const error = messages.find(message => message.severity === "error");
	if (error) throw new Error(`Lean proof rejected: ${clip(error.data)}`);
	const reports = messages.filter(message => message.line === source.reportLine);
	if (reports.length !== 1 || reports[0].severity !== "information") {
		throw new Error(
			"Lean proof check failed: Lean did not produce exactly one axiom report for the checked theorem.",
		);
	}
	const data = reports[0].data.trim();
	const quoted = `'${source.name}'`;
	if (data === `${quoted} does not depend on any axioms`) return;
	const prefix = `${quoted} depends on axioms: [`;
	if (!data.startsWith(prefix) || !data.endsWith("]")) {
		throw new Error(`Lean proof check failed: unrecognized axiom report: ${clip(data)}`);
	}
	const axioms = data
		.slice(prefix.length, -1)
		.split(",")
		.map(axiom => axiom.trim())
		.filter(Boolean);
	const extra = axioms.filter(axiom => !Object.hasOwn(ALLOWED_AXIOMS, axiom));
	if (extra.length > 0) throw new Error(`Lean proof rejected: depends on disallowed axioms: ${extra.join(", ")}.`);
}

// Bound host memory too: a small invalid term can produce very large diagnostics.
async function readReport(stream: ReadableStream<Uint8Array>): Promise<string> {
	let bytes = 0;
	const decoder = new TextDecoder();
	let text = "";
	for await (const chunk of stream) {
		bytes += chunk.byteLength;
		if (bytes > 1_048_576) throw new RangeError("Lean output exceeded 1 MiB");
		text += decoder.decode(chunk, { stream: true });
	}
	return text + decoder.decode();
}

async function removeContainer(docker: string, name: string, env: Record<string, string>): Promise<void> {
	try {
		await ptree.exec([docker, "rm", "--force", name], {
			env,
			timeout: CLEANUP_TIMEOUT_MS,
			allowNonZero: true,
			allowAbort: true,
		});
	} catch {
		// Best effort: `--rm` also removes the container once its process ends.
	}
}

/**
 * Type-checks `statement` with `proof` in an isolated Lean 4 container.
 * Resolves only after Lean itself confirmed the theorem with standard axioms;
 * throws a descriptive Error otherwise (invalid input, missing runtime,
 * timeout, abort, Lean error, or disallowed axioms).
 */
export async function checkLeanProof(
	artifact: LeanProofArtifact,
	signal?: AbortSignal,
	options: LeanProofCheckOptions = {},
): Promise<void> {
	const statement = screen("statement", artifact?.statement, LEAN_STATEMENT_MAX_CHARS);
	const proof = screen("proof", artifact?.proof, LEAN_PROOF_MAX_CHARS);
	const image = resolveImage();
	const docker = options.docker ?? $which("docker", { requireAbsolutePaths: true });
	if (!docker) throw new Error("Lean proof check unavailable: docker CLI not found on PATH.");
	if (signal?.aborted) throw new Error("Lean proof check aborted before start.");

	const source = buildSource(statement, proof);
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const containerName = `omp-lean4-${randomBytes(12).toString("hex")}`;
	const env = dockerEnv();
	const argv = [
		docker,
		"run",
		"--rm",
		"--interactive",
		"--pull=never",
		`--name=${containerName}`,
		"--network=none",
		"--ipc=none",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges",
		"--read-only",
		"--user=65534:65534",
		"--pids-limit=64",
		"--memory=2g",
		"--memory-swap=2g",
		"--cpus=1",
		"--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m",
		"--workdir=/tmp",
		"--no-healthcheck",
		"--entrypoint=lean",
		image,
		"--json",
		"--stdin",
	];

	let result: Pick<ptree.ExecResult, "stdout" | "stderr" | "exitCode">;
	try {
		using child = ptree.spawn(argv, { env, stdin: Buffer.from(source.text), signal, timeout: timeoutMs });
		const [exitCode, stdout] = await Promise.all([child.exited, readReport(child.stdout)]);
		result = { exitCode, stdout, stderr: child.peekStderr() };
	} catch (error) {
		await removeContainer(docker, containerName, env);
		if (error instanceof ptree.TimeoutError) {
			throw new Error(`Lean proof check timed out after ${timeoutMs}ms.`, { cause: error });
		}
		if (error instanceof ptree.AbortError) throw new Error("Lean proof check aborted.", { cause: error });
		if (error instanceof RangeError) throw new Error(`Lean proof check failed: ${error.message}`, { cause: error });
		throw new Error(`Lean proof check unavailable: could not run docker: ${clip(String(error))}`, { cause: error });
	}

	if (result.exitCode === 125 || result.exitCode === 126 || result.exitCode === 127) {
		throw new Error(
			`Lean proof check unavailable: docker could not start lean from ${LEAN4_IMAGE_ENV} (exit ${result.exitCode}; images are never pulled): ${clip(result.stderr)}`,
		);
	}
	verifyReport(result.stdout, source);
	if (result.exitCode !== 0) {
		throw new Error(`Lean proof check failed: lean exited with ${result.exitCode}: ${clip(result.stderr)}`);
	}
}
