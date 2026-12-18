import { describe, expect, it } from "bun:test";
import {
	buildModelReport,
	formatModelReportLine,
	formatModelReportSummary,
	type ModelReport,
} from "@oh-my-pi/pi-coding-agent/session/model-report";

const twoHops: ModelReport = {
	requested: "factory-droid/claude-haiku-5-5",
	ran: "anthropic/claude-haiku-5-5",
	effort: "xhigh",
	effortRequested: "low",
	switches: [
		{
			from: "factory-droid/claude-haiku-5-5",
			to: "factory-droid/deepseek-v4.1-flash-1017",
			effortFrom: "low",
			effortTo: "max",
			reason: "usage reserve 1%",
			kind: "usage",
		},
		{
			from: "factory-droid/deepseek-v4.1-flash-1017",
			to: "anthropic/claude-haiku-5-5",
			effortFrom: "max",
			effortTo: "xhigh",
			reason: "usage reserve 1%",
			kind: "usage",
		},
	],
};

describe("model report", () => {
	it("renders what ran without optional attributes when nothing differs", () => {
		expect(
			formatModelReportLine({
				requested: "@task:high",
				ran: "anthropic/claude-opus-5-5",
				effort: "high",
				effortRequested: "high",
				switches: [],
			}),
		).toBe('<model requested="@task:high" ran="anthropic/claude-opus-5-5" effort="high"/>');
	});

	it("chains every hop and shows the requested effort that did not survive", () => {
		expect(formatModelReportLine(twoHops)).toBe(
			'<model requested="factory-droid/claude-haiku-5-5" ran="anthropic/claude-haiku-5-5" effort="xhigh"' +
				' fallback="factory-droid/claude-haiku-5-5 -> factory-droid/deepseek-v4.1-flash-1017: usage reserve 1%; -> anthropic/claude-haiku-5-5: usage reserve 1%"' +
				' effort-requested="low"/>',
		);
	});

	it("escapes attribute values onto one line and appends policy findings", () => {
		const line = formatModelReportLine({
			ran: "provider/model",
			switches: [{ from: "a/b", to: "c/d", reason: 'Request failed: "quota"\n<retry> & more', kind: "retry" }],
			policyViolations: ["report: a/b:low is not in modelPolicy"],
		});
		expect(line).toBe(
			'<model ran="provider/model" fallback="a/b -> c/d: Request failed: &quot;quota&quot; &lt;retry> &amp; more"' +
				' policy="report: a/b:low is not in modelPolicy"/>',
		);
	});

	it("summarizes the run for the print-mode stderr line", () => {
		expect(formatModelReportSummary(twoHops)).toBe(
			"anthropic/claude-haiku-5-5:xhigh (requested factory-droid/claude-haiku-5-5:low; usage reserve 1% -> factory-droid/deepseek-v4.1-flash-1017, then usage reserve 1% -> anthropic/claude-haiku-5-5; effort low->xhigh)",
		);
		expect(
			formatModelReportSummary({
				requested: "@smol:low",
				ran: "x/y",
				effort: "low",
				effortRequested: "low",
				switches: [],
			}),
		).toBe("x/y:low (requested @smol:low)");
	});

	it("builds from session state, leaving absent facts out", () => {
		expect(buildModelReport({ ran: "x/y", switches: [], policyViolations: [] })).toEqual({
			ran: "x/y",
			switches: [],
		});
	});
});
