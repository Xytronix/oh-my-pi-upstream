import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import type { MergedPaper } from "@oh-my-pi/pi-coding-agent/web/search/providers/papers/merge";
import { enrichWithUnpaywall } from "@oh-my-pi/pi-coding-agent/web/search/providers/papers/unpaywall";

const EMAIL = "lit@example.org";

type Route = (url: URL, init?: RequestInit) => Response | Promise<Response>;

/** Serves Unpaywall by bare DOI, recording every requested URL. */
function unpaywall(byDoi: Record<string, Route>, calls: URL[] = []): FetchImpl {
	return async (input, init) => {
		const url = new URL(String(input));
		calls.push(url);
		if (url.hostname !== "api.unpaywall.org") throw new Error(`Unexpected fetch in unpaywall test: ${url}`);
		const doi = decodeURIComponent(url.pathname.replace(/^\/v2\//, ""));
		const route = byDoi[doi];
		return route ? route(url, init) : new Response("not found", { status: 404 });
	};
}

const json = (body: unknown) => () => Response.json(body);
const oa = (pdf: string | null, landing = "https://example.org/landing") =>
	json({ is_oa: true, best_oa_location: { url_for_pdf: pdf, url_for_landing_page: landing } });

function entry(doi: string | undefined, pdfUrl?: string): MergedPaper {
	return { paper: { title: `Work ${doi}`, doi, pdfUrl, authors: [] }, sources: ["crossref"], bestRank: 0, order: 0 };
}

describe("enrichWithUnpaywall", () => {
	it("fills the best open-access PDF, falling back to the landing page", async () => {
		const entries = [entry("10.1/pdf"), entry("10.1/landing")];
		const fetch = unpaywall({
			"10.1/pdf": oa("https://repo.org/a.pdf"),
			"10.1/landing": oa(null, "https://repo.org/b"),
		});

		expect(await enrichWithUnpaywall(entries, { fetch, email: EMAIL })).toBe(2);
		expect(entries.map(e => e.paper.pdfUrl)).toEqual(["https://repo.org/a.pdf", "https://repo.org/b"]);
	});

	it("leaves closed-access works without a link", async () => {
		const entries = [entry("10.1/closed")];
		const fetch = unpaywall({
			"10.1/closed": json({ is_oa: false, best_oa_location: { url_for_pdf: "https://paywall.org/x.pdf" } }),
		});

		expect(await enrichWithUnpaywall(entries, { fetch, email: EMAIL })).toBe(0);
		expect(entries[0].paper.pdfUrl).toBeUndefined();
	});

	it("never looks up or overwrites a work that already has a PDF, nor one without a DOI", async () => {
		const calls: URL[] = [];
		const entries = [entry("10.1/has-pdf", "https://index.org/own.pdf"), entry(undefined)];
		const fetch = unpaywall({ "10.1/has-pdf": oa("https://repo.org/other.pdf") }, calls);

		expect(await enrichWithUnpaywall(entries, { fetch, email: EMAIL })).toBe(0);
		expect(entries[0].paper.pdfUrl).toBe("https://index.org/own.pdf");
		expect(calls).toHaveLength(0);
	});

	it("looks up only the first maxLookups eligible works, in order", async () => {
		const calls: URL[] = [];
		const entries = [entry("10.1/a"), entry("10.1/skip", "https://x.org/s.pdf"), entry("10.1/b"), entry("10.1/c")];
		const fetch = unpaywall(
			{
				"10.1/a": oa("https://r.org/a.pdf"),
				"10.1/b": oa("https://r.org/b.pdf"),
				"10.1/c": oa("https://r.org/c.pdf"),
			},
			calls,
		);

		expect(await enrichWithUnpaywall(entries, { fetch, email: EMAIL, maxLookups: 2 })).toBe(2);
		expect(calls.map(url => decodeURIComponent(url.pathname))).toEqual(["/v2/10.1/a", "/v2/10.1/b"]);
		expect(entries[3].paper.pdfUrl).toBeUndefined();
	});

	it("caps a batch at 10 lookups by default", async () => {
		const calls: URL[] = [];
		const entries = Array.from({ length: 12 }, (_, i) => entry(`10.1/w${i}`));

		await enrichWithUnpaywall(entries, { fetch: unpaywall({}, calls), email: EMAIL });
		expect(calls).toHaveLength(10);
	});

	it("swallows failed lookups and still enriches the rest", async () => {
		const entries = [entry("10.1/throws"), entry("10.1/http500"), entry("10.1/garbage"), entry("10.1/ok")];
		const fetch = unpaywall({
			"10.1/throws": () => {
				throw new TypeError("network down");
			},
			"10.1/http500": () => new Response("boom", { status: 500 }),
			"10.1/garbage": () => new Response("<html>", { status: 200 }),
			"10.1/ok": oa("https://r.org/ok.pdf"),
		});

		expect(await enrichWithUnpaywall(entries, { fetch, email: EMAIL })).toBe(1);
		expect(entries.map(e => e.paper.pdfUrl)).toEqual([undefined, undefined, undefined, "https://r.org/ok.pdf"]);
	});

	it("resolves once the caller aborts instead of waiting on a hung lookup", async () => {
		const controller = new AbortController();
		const entries = [entry("10.1/hang")];
		const fetch = unpaywall({
			"10.1/hang": (_url, init) => {
				const { promise, reject } = Promise.withResolvers<Response>();
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
				// The lookup is in flight and would never answer; only the caller's abort ends it.
				controller.abort();
				return promise;
			},
		});

		expect(await enrichWithUnpaywall(entries, { fetch, email: EMAIL, signal: controller.signal })).toBe(0);
		expect(entries[0].paper.pdfUrl).toBeUndefined();
	});

	it("identifies by email and requests the lower-cased, encoded DOI", async () => {
		const calls: URL[] = [];
		const entries = [entry("10.1002/(SICI)1097#x")];

		await enrichWithUnpaywall(entries, { fetch: unpaywall({}, calls), email: EMAIL });
		expect(calls).toHaveLength(1);
		expect(calls[0].searchParams.get("email")).toBe(EMAIL);
		expect(calls[0].hash).toBe("");
		expect(decodeURIComponent(calls[0].pathname)).toBe("/v2/10.1002/(sici)1097#x");
	});
});
