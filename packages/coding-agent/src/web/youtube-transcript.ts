/**
 * Timestamped YouTube transcripts from SerpApi's `youtube_video_transcript`
 * engine, reached through the Bifrost MCP gateway.
 *
 * The gateway caps an `executeToolCode` return value at 32 KiB, and a long
 * video's transcript runs to 100 KB and more. The sandbox therefore projects
 * SerpApi's reply down to `m:ss text` lines and hands them back in pages under
 * the cap; SerpApi serves the repeated identical search from its cache, so the
 * extra pages cost neither quota nor a fresh scrape.
 */
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import {
	asArray,
	asRecord,
	callGatewayCode,
	GatewayError,
	type GatewayCallOptions,
	toStarlark,
} from "./gateway/bifrost-mcp";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
/** Bytes of transcript lines per page; leaves room under the 32 KiB cap for JSON quoting and chapters. */
const PAGE_BYTES = 24_000;
/** ~5 hours of speech; a longer transcript is cut with a note rather than fetched without bound. */
const MAX_PAGES = 12;
const OEMBED_URL = "https://www.youtube.com/oembed";

export interface YouTubeChapter {
	title: string;
	start: string;
}

export interface YouTubeTranscript {
	videoId: string;
	url: string;
	title?: string;
	channel?: string;
	chapters: YouTubeChapter[];
	/** `m:ss text` lines in playback order. */
	lines: string[];
	/** Segments SerpApi returned; more than `lines.length` when the page cap cut the transcript. */
	totalSegments: number;
}

/**
 * The 11-character video id a YouTube URL (watch, youtu.be, shorts, embed,
 * live, v) or a bare id names, or `undefined` for anything else.
 */
export function youtubeVideoId(input: string): string | undefined {
	const text = input.trim();
	if (VIDEO_ID.test(text)) return text;
	let url: URL;
	try {
		url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
	} catch {
		return undefined;
	}
	const host = url.hostname.replace(/^(www|m|music)\./, "");
	const [first, second] = url.pathname.split("/").filter(Boolean);
	let id: string | null | undefined;
	if (host === "youtu.be") id = first;
	else if (host === "youtube.com" || host === "youtube-nocookie.com") {
		id =
			first === "watch"
				? url.searchParams.get("v")
				: ["shorts", "embed", "live", "v"].includes(first ?? "")
					? second
					: undefined;
	}
	return id && VIDEO_ID.test(id) ? id : undefined;
}

/** Starlark snippet returning one page of projected transcript lines, starting at segment `start`. */
function pageCode(videoId: string, start: number): string {
	return [
		"def page(start, budget):",
		`    r = SerpAPI.search(mode="compact", params={"engine": "youtube_video_transcript", "v": ${toStarlark(videoId)}})`,
		'    if type(r) != "dict" or type(r.get("result")) != "string":',
		'        fail("SerpApi returned no transcript payload: " + str(r)[:300])',
		'    d = json.decode(r["result"])',
		'    if d.get("error"):',
		'        return {"error": str(d["error"])}',
		'    segs = d.get("transcript") or []',
		"    lines = []",
		"    used = 0",
		"    for s in segs[start:]:",
		'        line = (s.get("start_time_text") or "") + " " + (s.get("snippet") or "")',
		"        if lines and used + len(line) > budget:",
		"            break",
		"        lines.append(line)",
		"        used += len(line) + 8",
		'    out = {"total": len(segs), "lines": lines}',
		"    if start == 0:",
		'        out["chapters"] = [{"title": c.get("chapter") or "", "start": c.get("start_time_text") or ""} for c in (d.get("chapters") or [])]',
		"    return out",
		`result = page(${start}, ${PAGE_BYTES})`,
	].join("\n");
}

interface TranscriptPage {
	total: number;
	lines: string[];
	chapters?: YouTubeChapter[];
}

function parsePage(value: unknown): TranscriptPage {
	const record = asRecord(value);
	if (!record) throw new GatewayError("SerpApi transcript page was not an object.", 502);
	if (typeof record.error === "string") throw new GatewayError(`SerpApi: ${record.error}`, 404);
	const total = typeof record.total === "number" ? record.total : 0;
	const lines = asArray(record.lines).filter((line): line is string => typeof line === "string");
	const chapters = asArray(record.chapters).flatMap(entry => {
		const chapter = asRecord(entry);
		return typeof chapter?.title === "string" && chapter.title
			? [{ title: chapter.title, start: typeof chapter.start === "string" ? chapter.start : "" }]
			: [];
	});
	return { total, lines, chapters };
}

/** Title and channel from YouTube's keyless oEmbed endpoint; omitted when it does not answer. */
async function fetchOEmbed(
	url: string,
	signal: AbortSignal | undefined,
	fetchImpl: FetchImpl,
): Promise<{ title?: string; channel?: string }> {
	try {
		const response = await fetchImpl(`${OEMBED_URL}?${new URLSearchParams({ url, format: "json" })}`, { signal });
		if (!response.ok) return {};
		const record = asRecord(await response.json());
		return {
			title: typeof record?.title === "string" ? record.title : undefined,
			channel: typeof record?.author_name === "string" ? record.author_name : undefined,
		};
	} catch {
		return {};
	}
}

/**
 * Fetch the transcript of `videoId`, paging under the gateway cap.
 *
 * @throws GatewayError when the gateway is unconfigured or fails, when SerpApi
 * reports no transcript (captions disabled, private video), or when the video
 * has no transcript segments.
 */
export async function fetchYouTubeTranscript(
	videoId: string,
	options: GatewayCallOptions = {},
): Promise<YouTubeTranscript> {
	const url = `https://www.youtube.com/watch?v=${videoId}`;
	const [first, meta] = await Promise.all([
		callGatewayCode(pageCode(videoId, 0), options).then(parsePage),
		fetchOEmbed(url, options.signal, options.fetch ?? fetch),
	]);
	if (first.total === 0 || first.lines.length === 0) {
		throw new GatewayError(`SerpApi returned no transcript segments for video ${videoId}.`, 404);
	}
	const lines = [...first.lines];
	for (let pages = 1; lines.length < first.total && pages < MAX_PAGES; pages++) {
		const next = parsePage(await callGatewayCode(pageCode(videoId, lines.length), options));
		if (next.lines.length === 0) break;
		lines.push(...next.lines);
	}
	return {
		videoId,
		url,
		title: meta.title,
		channel: meta.channel,
		chapters: first.chapters ?? [],
		lines,
		totalSegments: first.total,
	};
}

/** Markdown for a fetched transcript: header, chapters, then the timestamped lines. */
export function renderYouTubeTranscript(transcript: YouTubeTranscript): string {
	const parts = [`# ${transcript.title ?? `YouTube video ${transcript.videoId}`}`, ""];
	if (transcript.channel) parts.push(`**Channel:** ${transcript.channel}`);
	parts.push(`**Video ID:** ${transcript.videoId}`, `**URL:** ${transcript.url}`, "");
	if (transcript.chapters.length > 0) {
		parts.push("## Chapters", "", ...transcript.chapters.map(chapter => `- ${chapter.start} ${chapter.title}`), "");
	}
	parts.push("## Transcript", "", ...transcript.lines);
	if (transcript.lines.length < transcript.totalSegments) {
		parts.push(
			"",
			`*Transcript cut after ${transcript.lines.length} of ${transcript.totalSegments} segments (page limit).*`,
		);
	}
	return `${parts.join("\n")}\n`;
}
