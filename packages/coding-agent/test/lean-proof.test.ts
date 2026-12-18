import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkLeanProof, LEAN4_IMAGE_ENV } from "../src/lean-proof";

const HEX = "0123456789abcdef".repeat(4);
const IMAGE = `ghcr.io/leanprover/lean4@sha256:${HEX}`;
const TOY = { statement: "∀ n : Nat, n + 0 = n", proof: "by intro n; rfl" };

type FakeMode =
	| "ok"
	| "standard-axioms"
	| "sorry-axiom"
	| "lean-error"
	| "forged-line"
	| "wrong-name"
	| "duplicate-report"
	| "excess-output"
	| "silent"
	| "plain-text"
	| "nonzero-with-report"
	| "image-missing"
	| "hang";

// Stands in for the docker CLI: records argv and stdin, then answers like `lean --json --stdin`.
const FAKE_DOCKER = (log: string, mode: FakeMode) => `#!${process.execPath}
import * as fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "rm") process.exit(0);
const input = await Bun.stdin.text();
fs.writeFileSync(${JSON.stringify(`${log}.stdin`)}, input);
const lines = input.split("\\n");
const index = lines.findIndex(line => line.startsWith("#print axioms "));
const name = lines[index].slice("#print axioms ".length);
const reportLine = index + 1;
const emit = (severity, line, data) =>
	console.log(JSON.stringify({ severity, pos: { line, column: 0 }, fileName: "<stdin>", data }));
const clean = "'" + name + "' does not depend on any axioms";
switch (${JSON.stringify(mode)}) {
	case "ok":
		emit("information", reportLine, clean);
		break;
	case "standard-axioms":
		emit("information", reportLine, "'" + name + "' depends on axioms: [propext, Classical.choice, Quot.sound]");
		break;
	case "sorry-axiom":
		emit("warning", 2, "declaration uses 'sorry'");
		emit("information", reportLine, "'" + name + "' depends on axioms: [sorryAx]");
		break;
	case "lean-error":
		emit("error", 3, "type mismatch");
		emit("information", reportLine, clean);
		process.exit(1);
	case "forged-line":
		emit("information", reportLine - 1, clean);
		break;
	case "wrong-name":
		emit("information", reportLine, "'ompClaim_forged' does not depend on any axioms");
		break;
	case "duplicate-report":
		emit("information", reportLine, clean);
		emit("information", reportLine, clean);
		break;
	case "excess-output":
		emit("information", 2, "x".repeat(1_048_576));
		emit("information", reportLine, clean);
		break;
	case "silent":
		break;
	case "plain-text":
		console.log(clean);
		break;
	case "nonzero-with-report":
		emit("information", reportLine, clean);
		process.exit(1);
	case "image-missing":
		console.error("Unable to find image locally");
		process.exit(125);
	case "hang":
		await Bun.sleep(60_000);
}
`;

let dir: string;
let previousImage: string | undefined;

function fakeDocker(mode: FakeMode): {
	docker: string;
	calls: () => string[][];
	stdin: () => string;
	stdinWritten: () => Promise<void>;
} {
	const log = path.join(dir, `docker-${mode}.log`);
	const docker = path.join(dir, `docker-${mode}.ts`);
	fs.writeFileSync(docker, FAKE_DOCKER(log, mode), { mode: 0o755 });
	return {
		docker,
		calls: () =>
			fs.existsSync(log)
				? fs
						.readFileSync(log, "utf8")
						.split("\n")
						.filter(Boolean)
						.map(line => JSON.parse(line) as string[])
				: [],
		stdin: () => fs.readFileSync(`${log}.stdin`, "utf8"),
		// Resolves once the fake CLI has consumed the Lean source, i.e. the check is in flight.
		stdinWritten: () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			const watcher = fs.watch(dir, () => {
				if (!fs.existsSync(`${log}.stdin`)) return;
				watcher.close();
				resolve();
			});
			return promise;
		},
	};
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "lean-proof-test-"));
	previousImage = process.env[LEAN4_IMAGE_ENV];
	process.env[LEAN4_IMAGE_ENV] = IMAGE;
});

afterEach(() => {
	if (previousImage === undefined) delete process.env[LEAN4_IMAGE_ENV];
	else process.env[LEAN4_IMAGE_ENV] = previousImage;
	fs.rmSync(dir, { recursive: true, force: true });
});

describe("checkLeanProof sandbox invocation", () => {
	it("accepts the toy theorem only through a locked-down, never-pulling docker run of lean on stdin", async () => {
		const fake = fakeDocker("ok");
		await checkLeanProof(TOY, undefined, { docker: fake.docker });

		const [run] = fake.calls();
		expect(run.slice(0, 4)).toEqual(["run", "--rm", "--interactive", "--pull=never"]);
		for (const flag of [
			"--network=none",
			"--cap-drop=ALL",
			"--security-opt=no-new-privileges",
			"--read-only",
			"--user=65534:65534",
			"--entrypoint=lean",
		]) {
			expect(run).toContain(flag);
		}
		expect(run.slice(-3)).toEqual([IMAGE, "--json", "--stdin"]);
		expect(run.some(arg => /^(?:-v|--volume|--mount|--privileged|--env|-e|--env-file)\b/.test(arg))).toBe(false);

		const source = fake.stdin();
		expect(source).toContain(`(\n${TOY.statement}\n) := (\n${TOY.proof}\n)`);
		expect(source.trimEnd().split("\n").at(-1)).toMatch(/^#print axioms ompClaim_[0-9a-f]{32}$/);
	});

	it("uses a fresh theorem name per check so a report cannot be replayed", async () => {
		const fake = fakeDocker("ok");
		await checkLeanProof(TOY, undefined, { docker: fake.docker });
		const first = fake.stdin();
		await checkLeanProof(TOY, undefined, { docker: fake.docker });
		expect(fake.stdin()).not.toBe(first);
	});

	it("accepts the standard classical axioms", async () => {
		const fake = fakeDocker("standard-axioms");
		await expect(checkLeanProof(TOY, undefined, { docker: fake.docker })).resolves.toBeUndefined();
	});

	it.each([
		["sorry-axiom", /disallowed axioms: sorryAx/],
		["lean-error", /rejected: type mismatch/],
		["forged-line", /exactly one axiom report/],
		["wrong-name", /unrecognized axiom report/],
		["duplicate-report", /exactly one axiom report/],
		["excess-output", /output exceeded/],
		["silent", /exactly one axiom report/],
		["plain-text", /non-JSON/],
		["nonzero-with-report", /lean exited with 1/],
	] as const)("refuses success when Lean output is %s", async (mode, message) => {
		const fake = fakeDocker(mode);
		await expect(checkLeanProof(TOY, undefined, { docker: fake.docker })).rejects.toThrow(message);
	});
});

describe("checkLeanProof runtime configuration", () => {
	it("refuses without an operator image and never invokes docker", async () => {
		delete process.env[LEAN4_IMAGE_ENV];
		const fake = fakeDocker("ok");
		await expect(checkLeanProof(TOY, undefined, { docker: fake.docker })).rejects.toThrow(LEAN4_IMAGE_ENV);
		expect(fake.calls()).toEqual([]);
	});

	it.each([
		"leanprover/lean4:v4.15.0",
		"lean4",
		"lean4@sha256:abc",
		`sha256:${HEX.toUpperCase()}`,
		`lean4:v4@sha256:${HEX}`,
		`--privileged@sha256:${HEX}`,
		`lean4@sha256:${HEX} --privileged`,
		`/host/path@sha256:${HEX}`,
	])("refuses mutable or malformed image %p", async image => {
		process.env[LEAN4_IMAGE_ENV] = image;
		const fake = fakeDocker("ok");
		await expect(checkLeanProof(TOY, undefined, { docker: fake.docker })).rejects.toThrow(/immutable/);
		expect(fake.calls()).toEqual([]);
	});

	it.each([`sha256:${HEX}`, `localhost:5000/team/lean4@sha256:${HEX}`])("accepts pinned image %p", async image => {
		process.env[LEAN4_IMAGE_ENV] = image;
		const fake = fakeDocker("ok");
		await checkLeanProof(TOY, undefined, { docker: fake.docker });
		expect(fake.calls()[0]).toContain(image);
	});

	it("reports an image that is not present locally as unavailable", async () => {
		const fake = fakeDocker("image-missing");
		await expect(checkLeanProof(TOY, undefined, { docker: fake.docker })).rejects.toThrow(
			/unavailable.*never pulled.*Unable to find image/,
		);
	});

	it("reports a missing docker CLI as unavailable", async () => {
		await expect(checkLeanProof(TOY, undefined, { docker: path.join(dir, "no-docker") })).rejects.toThrow(
			/unavailable/,
		);
	});
});

describe("checkLeanProof cancellation", () => {
	// Real deadline: the timeout kills an actual child process, which fake timers cannot drive.
	it("times out and force-removes the named container", async () => {
		const fake = fakeDocker("hang");
		const started = Date.now();
		await expect(checkLeanProof(TOY, undefined, { docker: fake.docker, timeoutMs: 300 })).rejects.toThrow(
			/timed out after 300ms/,
		);
		expect(Date.now() - started).toBeLessThan(10_000);
		const [run, cleanup] = fake.calls();
		const name = run.find(arg => arg.startsWith("--name="))!.slice("--name=".length);
		expect(cleanup).toEqual(["rm", "--force", name]);
	});

	it("aborts on signal and force-removes the named container", async () => {
		const fake = fakeDocker("hang");
		const controller = new AbortController();
		const inFlight = fake.stdinWritten();
		const check = checkLeanProof(TOY, controller.signal, { docker: fake.docker });
		await inFlight;
		controller.abort();
		await expect(check).rejects.toThrow(/aborted/);
		const [run, cleanup] = fake.calls();
		const name = run.find(arg => arg.startsWith("--name="))!.slice("--name=".length);
		expect(cleanup).toEqual(["rm", "--force", name]);
	});

	it("does not start when already aborted", async () => {
		const fake = fakeDocker("ok");
		await expect(checkLeanProof(TOY, AbortSignal.abort(), { docker: fake.docker })).rejects.toThrow(/aborted/);
		expect(fake.calls()).toEqual([]);
	});
});

describe("checkLeanProof input screening", () => {
	it.each([
		["statement", "True) := trivial\n#eval 1\ntheorem x : (True", /forbidden syntax "#"/],
		["statement", "True) := trivial\ntheorem x : (True", /unbalanced brackets/],
		["proof", "by run_tac pure ()", /forbidden word "run_tac"/],
		["proof", "sorry", /forbidden word "sorry"/],
		["proof", "by exact Foo.sorry", /forbidden word "sorry"/],
		["proof", "by native_decide", /forbidden word "native_decide"/],
		["proof", "by admit", /forbidden word "admit"/],
		["statement", "open Nat in ∀ n : Nat, n + 0 = n", /forbidden word "open"/],
		["proof", "set_option maxHeartbeats 0 in by intro n; rfl", /forbidden word "set_option"/],
		["proof", 'by exact include_str "/etc/passwd"', /forbidden syntax/],
		["proof", "by exact decl_name%", /elaborator/],
		["proof", "by intro n; rfl -- )", /forbidden syntax "--"/],
		["proof", "by /- ) -/ intro n; rfl", /forbidden syntax/],
		["proof", "by exact ')'", /character literal/],
		["proof", "by exact «weird)»", /forbidden syntax/],
		["proof", "by exact `(term)", /forbidden syntax/],
		["proof", "@[simp] by rfl", /forbidden syntax "@\["/],
		["proof", "by\tintro n; rfl", /control/],
		["proof", "by intro n\u202e; rfl", /control/],
		["proof", "by elab_rules", /forbidden word "elab_rules"/],
		["proof", "by exact (unsafeCast 0)", /forbidden word "unsafeCast"/],
		["statement", "   ", /nonblank/],
		["proof", "x".repeat(16385), /exceeds/],
	] as const)("rejects %s %p before docker runs", async (field, text, message) => {
		const fake = fakeDocker("ok");
		const artifact = { ...TOY, [field]: text };
		await expect(checkLeanProof(artifact, undefined, { docker: fake.docker })).rejects.toThrow(message);
		expect(fake.calls()).toEqual([]);
	});

	it("allows primes, anonymous constructors, modulo, and multi-line tactic proofs", async () => {
		const fake = fakeDocker("ok");
		await checkLeanProof(
			{ statement: "∀ n' : Nat, ∃ m, m = n' % 2 + 0", proof: "by\n  intro n'\n  exact ⟨n' % 2, by rfl⟩" },
			undefined,
			{ docker: fake.docker },
		);
		expect(fake.calls()).toHaveLength(1);
	});
});
