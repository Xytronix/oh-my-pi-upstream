import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";

afterEach(() => {
	clearCustomApis();
});

describe("auth-gateway GET /v1/models", () => {
	it("advertises provider-qualified ids and dedupes bare/qualified twins", async () => {
		registerMockApi();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-models-list-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		const anthropic = createMockModel({ provider: "anthropic", id: "claude-opus-4-8" });
		const devin = createMockModel({ provider: "devin", id: "claude-opus-4-8" });
		// Mirror runServe's resolver map: it registers a qualified key AND a bare
		// fallback key per model, so `listModels` yields the bare winner twice.
		const models = [anthropic.model, anthropic.model, devin.model];
		const handle = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["t"],
			storage,
			resolveModel: () => undefined,
			listModels: () => models,
			version: "test",
		});
		try {
			const res = await fetch(`${handle.url}/v1/models`, {
				headers: { Authorization: "Bearer t" },
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as { data: Array<{ id: string; owned_by: string }> };
			// Two providers that share the bare id `claude-opus-4-8` are now
			// distinctly addressable, and the bare/qualified twin is deduped.
			expect(body.data.map(m => m.id)).toEqual(["anthropic/claude-opus-4-8", "devin/claude-opus-4-8"]);
			expect(body.data.find(m => m.id === "devin/claude-opus-4-8")?.owned_by).toBe("devin");
		} finally {
			await handle.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
