import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as stats from "@oh-my-pi/omp-stats";
import { launchStatsDashboard } from "../src/slash-commands/helpers/stats-dashboard";
import * as ternPage from "../src/tools/browser/tern/user-page";
import * as openUtils from "../src/utils/open";

describe("launchStatsDashboard", () => {
	const spies: Array<{ mockRestore(): void }> = [];

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
	});

	it("starts background ingest on the first and on every later launch", async () => {
		const startServer = spyOn(stats, "startServer").mockResolvedValue({
			hostname: "localhost",
			port: 3847,
			reused: false,
			stop: () => {},
		});
		spies.push(startServer);
		spies.push(spyOn(ternPage, "openTernPage").mockResolvedValue(null));
		spies.push(spyOn(openUtils, "openPath").mockImplementation(() => {}));

		await launchStatsDashboard({ port: 3847, host: "localhost" });
		await launchStatsDashboard({ port: 3847, host: "localhost" });

		expect(startServer).toHaveBeenCalledTimes(2);
		for (const call of startServer.mock.calls) {
			expect(call[2]?.ingest).toBe(true);
		}
	});
});
