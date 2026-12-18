import { expect, it, vi } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import { disposeAllVmContexts } from "../../src/eval/js/context-manager";
import type { ToolSession } from "../../src/tools";
import { EvalTool } from "../../src/tools/eval";
import { ToolAbortError } from "../../src/tools/tool-errors";
import * as toolTimeouts from "../../src/tools/tool-timeouts";
import { WaitTool } from "../../src/tools/wait";

function createHarness() {
	const dir = TempDir.createSync("eval-native-wait-");
	const manager = new AsyncJobManager({ onJobComplete: () => {} });
	const release = Promise.withResolvers<string>();
	let entered = Promise.withResolvers<void>();
	const session: ToolSession = {
		cwd: dir.path(),
		hasUI: false,
		settings: Settings.isolated({ "launch.enabled": false }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getSessionId: () => dir.path(),
		getEvalSessionId: () => dir.path(),
		asyncJobManager: manager,
		// Cells stay in the foreground until they settle: these cases measure the cell's own budget.
		timedPromotion: false,
	};
	const wait = new WaitTool(session);
	const executeWait = wait.execute.bind(wait);
	const observation = vi.spyOn(wait, "execute").mockImplementation((...args) => {
		entered.resolve();
		return executeWait(...args);
	});
	// Registries erase concrete schemas; the actual WaitTool still executes.
	const registeredWait = wait as unknown as AgentTool;
	session.getToolByName = name => (name === "wait" ? registeredWait : undefined);
	const timeout = vi.spyOn(toolTimeouts, "clampTimeout").mockReturnValue(0.1);
	return {
		manager,
		release,
		get entered() {
			return entered;
		},
		nextWaitEntry() {
			entered = Promise.withResolvers<void>();
			return entered.promise;
		},
		evalTool: new EvalTool(session),
		async dispose() {
			release.resolve("cleanup");
			observation.mockRestore();
			timeout.mockRestore();
			await disposeAllVmContexts();
			await manager.dispose({ timeoutMs: 1000 });
			await dir.remove();
		},
	};
}

it("keeps native waits outside the eval budget, retains state, and rearms the CPU deadline", async () => {
	const h = createHarness();
	const computeRelease = Promise.withResolvers<string>();
	try {
		await h.evalTool.execute("warm", { language: "js", code: "globalThis.retainedWaitValue = 41;", timeout: 0 });
		h.manager.register("bash", "pending job", async () => h.release.promise);
		const running = h.evalTool.execute("waiting", {
			language: "js",
			code: "await tool.wait({}); globalThis.retainedWaitValue++; return globalThis.retainedWaitValue;",
			timeout: 1,
		});
		await h.entered.promise;
		// Deliberately cross a real worker deadline after tool entry. Host fake
		// timers cannot advance the isolated Bun worker's clock.
		await Bun.sleep(250);
		h.release.resolve("native-job-finished");
		const result = await running;
		expect(result.details?.cells?.[0]?.status).toBe("complete");
		expect(result.details?.cells?.[0]?.output.trim()).toBe("42");
		const next = await h.evalTool.execute("after-wait", {
			language: "js",
			code: "return globalThis.retainedWaitValue;",
			timeout: 1,
		});
		expect(next.details?.cells?.[0]?.output.trim()).toBe("42");
		const computeEntered = h.nextWaitEntry();
		// A completed unowned job is auto-delivered to the harness sink and
		// consumed before the worker enters wait. Keep this job live until wait
		// has begun watching it so the cell actually resumes into CPU work.
		const computeId = h.manager.register("bash", "compute wakeup", async () => computeRelease.promise);
		const computing = h.evalTool.execute("compute", {
			language: "js",
			code: "await tool.wait({}); while (true) {}",
			timeout: 1,
		});
		await computeEntered;
		computeRelease.resolve("ready for compute");
		const compute = await computing;
		expect(h.manager.isJobResultConsumed(computeId)).toBe(true);
		expect(compute.isError).toBe(true);
		expect(compute.details?.cells?.[0]?.status).toBe("error");
		expect(compute.details?.cells?.[0]?.exitCode).toBeUndefined();
		expect(compute.details?.cells?.[0]?.output).toMatch(/timed? ?out|timeout/i);
	} finally {
		computeRelease.resolve("cleanup");
		await h.dispose();
	}
}, 20_000);

it("still lets caller cancellation interrupt native wait without consuming the pending job", async () => {
	const h = createHarness();
	const controller = new AbortController();
	try {
		const id = h.manager.register("bash", "pending job", async () => h.release.promise);
		const running = h.evalTool.execute(
			"aborted-wait",
			{ language: "js", code: "await tool.wait({});", timeout: 0 },
			controller.signal,
		);
		await h.entered.promise;
		controller.abort();
		// The cell runs as a foreground-backed job, whose caller abort ends the call by throwing.
		await expect(running).rejects.toBeInstanceOf(ToolAbortError);
		expect(h.manager.isJobResultConsumed(id)).toBe(false);
	} finally {
		await h.dispose();
	}
}, 20_000);
