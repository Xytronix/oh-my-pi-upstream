import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	configuredProviderIconValue,
	type MarkedModel,
	modelMarkProvider,
	providerIconPng,
	saveProviderIcon,
	setConfiguredProviderIcons,
	showProviderIconsFrom,
	writeProviderIconValue,
} from "@oh-my-pi/pi-coding-agent/config/provider-icons";
import { modelMark } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-browser";
import { readRgba } from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

/** RGBA at (`x`, `y`) of a decoded PNG. */
async function pixelReader(png: Uint8Array): Promise<(x: number, y: number) => number[]> {
	const image = await readRgba(new Bun.Image(png));
	if (!image) throw new Error("expected an 8-bit RGB(A) PNG");
	return (x, y) => {
		const at = (y * image.width + x) * 4;
		return [...image.pixels.subarray(at, at + 4)];
	};
}

/** A one-entry ICO holding a 2×2 32-bit bitmap: red, clear / green, blue (rows top-down). */
function bitmapIco(): Uint8Array {
	const dib = Buffer.alloc(40 + 16 + 8);
	dib.writeUInt32LE(40, 0);
	dib.writeInt32LE(2, 4);
	dib.writeInt32LE(4, 8); // colour rows + AND mask rows
	dib.writeUInt16LE(1, 12);
	dib.writeUInt16LE(32, 14);
	// Bottom-up BGRA: bottom row (green, blue), then top row (red, clear).
	Buffer.from([0, 255, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0]).copy(dib, 40);
	const header = Buffer.alloc(6 + 16);
	header.writeUInt16LE(1, 2);
	header.writeUInt16LE(1, 4);
	header[6] = 2;
	header[7] = 2;
	header.writeUInt16LE(32, 12);
	header.writeUInt32LE(dib.length, 14);
	header.writeUInt32LE(header.length, 18);
	return Buffer.concat([header, dib]);
}

describe("providerIconPng", () => {
	test("decodes an .ico bitmap entry upright with its alpha", async () => {
		const pixelAt = await pixelReader(await providerIconPng(bitmapIco()));
		const dominant = (pixel: number[]) => pixel.slice(0, 3).indexOf(Math.max(...pixel.slice(0, 3)));
		const topLeft = pixelAt(8, 8);
		const bottomLeft = pixelAt(8, 56);
		const bottomRight = pixelAt(56, 56);
		expect([dominant(topLeft), topLeft[3]]).toEqual([0, 255]);
		expect(pixelAt(56, 8)[3]).toBe(0);
		expect([dominant(bottomLeft), bottomLeft[3]]).toEqual([1, 255]);
		expect([dominant(bottomRight), bottomRight[3]]).toEqual([2, 255]);
	});

	test("centers a wide picture on a transparent square", async () => {
		const red = new Uint8Array(4 * 2 * 3);
		for (let i = 0; i < red.length; i += 3) red[i] = 255;
		const pixelAt = await pixelReader(await providerIconPng(encodeRawPng(red, 4, 2, 3)));
		expect(pixelAt(32, 4)[3]).toBe(0);
		expect(pixelAt(32, 60)[3]).toBe(0);
		expect(pixelAt(32, 32)).toEqual([255, 0, 0, 255]);
	});
});

describe("writeProviderIconValue", () => {
	let dir: string | undefined;
	afterEach(() => {
		if (dir) removeSyncWithRetries(dir);
		dir = undefined;
	});

	test("sets and clears `providerIcons`, leaving `providers` and comments untouched", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const file = path.join(dir, "models.yml");
		fs.writeFileSync(file, "# my providers\nproviders:\n  local:\n    baseUrl: http://localhost:1234 # lan box\n");

		await writeProviderIconValue(file, "local", "cpu");
		await writeProviderIconValue(file, "openai", "provider-icons/openai.png");
		expect(Bun.YAML.parse(fs.readFileSync(file, "utf8"))).toEqual({
			providers: { local: { baseUrl: "http://localhost:1234" } },
			providerIcons: { local: "cpu", openai: "provider-icons/openai.png" },
		});

		await writeProviderIconValue(file, "local", undefined);
		await writeProviderIconValue(file, "openai", undefined);
		const text = fs.readFileSync(file, "utf8");
		expect(text).toContain("# my providers");
		expect(text).toContain("# lan box");
		expect(Bun.YAML.parse(text)).toEqual({ providers: { local: { baseUrl: "http://localhost:1234" } } });
	});

	test("fills a bare `providerIcons:` key", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const file = path.join(dir, "models.yml");
		fs.writeFileSync(file, "providerIcons:\n");
		await writeProviderIconValue(file, "local", "cpu");
		expect(Bun.YAML.parse(fs.readFileSync(file, "utf8"))).toEqual({ providerIcons: { local: "cpu" } });
	});

	test("a provider's icon alone loads, shows, and leaves implicit discovery of that provider on", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const file = path.join(dir, "models.yml");
		fs.writeFileSync(file, "providerIcons:\n  ollama: cpu\n");
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(authStorage, file);
			showProviderIconsFrom(file);
			expect(registry.getError()).toBeUndefined();
			expect(registry.getDiscoverableProviders()).toContain("ollama");
			expect(configuredProviderIconValue("ollama")).toBe("cpu");
		} finally {
			setConfiguredProviderIcons(file, {});
			authStorage.close();
		}
	});

	test("another registry's models.yml leaves the shown icons alone", () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const shown = path.join(dir, "models.yml");
		const other = path.join(dir, "other", "models.yml");
		try {
			setConfiguredProviderIcons(shown, { local: "cpu" });
			showProviderIconsFrom(shown);
			setConfiguredProviderIcons(other, { local: "bug" });
			setConfiguredProviderIcons(path.join(dir, "missing", "models.yml"), {});
			expect(configuredProviderIconValue("local")).toBe("cpu");
		} finally {
			setConfiguredProviderIcons(shown, {});
			setConfiguredProviderIcons(other, {});
		}
	});

	test("a new picture gets a new file, so the saved value changes", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const file = path.join(dir, "models.yml");
		const picture = path.join(dir, "pic.png");
		const iconOf = (): string => /local: (\S+)/.exec(fs.readFileSync(file, "utf8"))?.[1] ?? "";
		try {
			fs.writeFileSync(picture, encodeRawPng(new Uint8Array([255, 0, 0]), 1, 1, 3));
			await saveProviderIcon(file, "local", { kind: "image", path: picture });
			const first = iconOf();
			fs.writeFileSync(picture, encodeRawPng(new Uint8Array([0, 0, 255]), 1, 1, 3));
			await saveProviderIcon(file, "local", { kind: "image", path: picture });
			const second = iconOf();
			expect(second).not.toBe(first);
			expect(fs.existsSync(path.join(dir, first))).toBe(true);
			expect(fs.existsSync(path.join(dir, second))).toBe(true);
		} finally {
			setConfiguredProviderIcons(file, {});
		}
	});
});

describe("modelMarkProvider", () => {
	const row = (provider: string, id: string): MarkedModel => ({
		provider,
		id,
		identity: classifyModel(provider, id, { lenient: true }),
	});

	test("a Bifrost row shows its model's maker, ahead of the route it goes through", () => {
		expect(modelMarkProvider({ provider: "bifrost", id: "Muxufo/deepseek-v4" })).toBe("deepseek");
		expect(modelMarkProvider(row("bifrost", "ExperientalLabs/claude-opus-4.8"))).toBe("anthropic");
		expect(modelMarkProvider(row("bifrost", "openrouter/z-ai/glm-5"))).toBe("zai");
		expect(modelMarkProvider(row("bifrost", "gemini/gemini-3-pro"))).toBe("google");
		expect(modelMarkProvider(row("bifrost", "Cline/x-ai/grok-4"))).toBe("xai");
		expect(modelMark(row("bifrost", "Raycast/gpt-5.5")).icon).toBe("provider:openai");
	});

	test("a Bifrost row of an unknown maker shows the provider its id routes through, else Bifrost", () => {
		expect(modelMarkProvider(row("bifrost", "NVIDIA/nvidia/nemotron-3-super"))).toBe("nvidia");
		expect(modelMarkProvider(row("bifrost", "mistral/codestral-2"))).toBe("mistral");
		expect(modelMarkProvider(row("bifrost", "Classifier/foo"))).toBe("bifrost");
		expect(modelMarkProvider(row("bifrost", "Raycast/sonar-pro"))).toBe("bifrost");
	});

	test("a Bifrost row through a gateway route shows the first routed provider with a logo", () => {
		expect(modelMarkProvider(row("bifrost", "team-gateway/devin/swe-2-1"))).toBe("devin");
		expect(modelMarkProvider(row("bifrost", "team-gateway/anthropic/claude-opus-5-5"))).toBe("anthropic");
		expect(modelMarkProvider(row("bifrost", "team-gateway/unknownthing/x"))).toBe("bifrost");
	});

	test("a web search row shows its engine's logo or configured icon, else the web provider's", () => {
		const file = path.join(os.tmpdir(), "omp-model-marks-missing", "models.yml");
		expect(modelMarkProvider(row("web", "exa"))).toBe("exa");
		expect(modelMarkProvider(row("web", "zai"))).toBe("zai");
		expect(modelMarkProvider(row("web", "hosted"))).toBe("web");
		expect(modelMarkProvider(row("web", "tinyfish"))).toBe("web");
		try {
			setConfiguredProviderIcons(file, { tinyfish: "search" });
			showProviderIconsFrom(file);
			expect(modelMarkProvider(row("web", "tinyfish"))).toBe("tinyfish");
		} finally {
			setConfiguredProviderIcons(file, {});
		}
	});

	test("rows of a provider without `model-logos` keep its own mark", () => {
		expect(modelMarkProvider(row("openrouter", "anthropic/claude-opus-4.8"))).toBe("openrouter");
		expect(modelMarkProvider(row("github-copilot", "claude-opus-4.8"))).toBe("github-copilot");
	});
});
