import { describe, expect, it } from "bun:test";
import { initDb } from "../src/db";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-reconcile-indexes-");

// The two whole-table reconciliation statements, as reconcile.ts runs them. Each must look
// rows up through an index; a scan of the session file per turn cost about 11 s per sync.
const TURN_COUNTS = `WITH counts AS (
	SELECT session_file, entry_id, COUNT(*) AS calls FROM tool_calls
	WHERE session_file LIKE 'ledger:%' GROUP BY session_file, entry_id)
	UPDATE tool_calls SET calls_in_turn = counts.calls FROM counts
	WHERE tool_calls.session_file = counts.session_file AND tool_calls.entry_id = counts.entry_id
		AND tool_calls.calls_in_turn <> counts.calls`;

const DUPLICATE_ORIGIN_SESSIONS = `SELECT weaker.session_file FROM source_sessions weaker JOIN source_sessions stronger
	ON stronger.session_id = weaker.session_id
	WHERE (weaker.origin = 'agentsview' AND stronger.origin IN ('transcript', 'ledger'))
		OR (weaker.origin = 'ledger' AND stronger.origin = 'transcript')`;

describe("reconcile lookups", () => {
	it("looks up tool turns and duplicate-origin sessions through indexes", async () => {
		const database = await initDb();
		const plan = (sql: string) =>
			database
				.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
				.all()
				.map(row => row.detail)
				.join("\n");
		expect(plan(TURN_COUNTS)).toContain("idx_tool_calls_session_entry");
		expect(plan(DUPLICATE_ORIGIN_SESSIONS)).toContain("idx_source_sessions_origin_session");
	});
});
