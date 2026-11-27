import { describe, it } from "node:test";
import assert from "node:assert";
import { condenseDailyLogs, DAILY_BLOCK_MAX_CHARS } from "../lib.ts";

const TODAY = "2026-11-27";
const YESTERDAY = "2026-11-26";
const dates = { today: TODAY, yesterday: YESTERDAY };

describe("condenseDailyLogs", () => {
	it("returns both days in full when they fit, newest day first", () => {
		const out = condenseDailyLogs(dates, { [TODAY]: "- today entry\n", [YESTERDAY]: "- yesterday entry\n" });
		assert.strictEqual(out, `## Daily log ${TODAY}\n- today entry\n\n## Daily log ${YESTERDAY}\n- yesterday entry`);
	});

	it("never exceeds the character budget, whatever the day lengths", () => {
		// Line lengths either side of the budget boundary, with and without a
		// second day: the accounting must charge each part for the blank line the
		// join inserts, so no combination can land over the cap.
		for (const lineLen of [1, 2, 7, 40, 99, 100, 101, 500, 1000, 1849, 1850, 1851, 1999, 2000, 2001, 5000]) {
			for (const lines of [1, 3, 12, 30]) {
				for (const withYesterday of [false, true]) {
					const body = Array.from({ length: lines }, () => "x".repeat(lineLen)).join("\n");
					const logs: Record<string, string | undefined> = { [TODAY]: body };
					if (withYesterday) logs[YESTERDAY] = body;
					const out = condenseDailyLogs(dates, logs, DAILY_BLOCK_MAX_CHARS);
					assert.ok(
						out.length <= DAILY_BLOCK_MAX_CHARS,
						`${lineLen}-char lines, ${lines} lines, yesterday ${withYesterday}: ${out.length} > ${DAILY_BLOCK_MAX_CHARS}`,
					);
				}
			}
		}
	});

	it("respects a budget smaller than the nudge", () => {
		const out = condenseDailyLogs(dates, { [TODAY]: "x".repeat(500) }, 60);
		assert.ok(out.length <= 60, `tail is ${out.length} chars`);
	});

	it("keeps whole lines and the latest entries when the day is cut", () => {
		const lines = Array.from({ length: 200 }, (_, i) => `- entry ${String(i).padStart(3, "0")} with enough text to fill the line`);
		const out = condenseDailyLogs(dates, { [TODAY]: lines.join("\n") });
		assert.ok(out.length <= DAILY_BLOCK_MAX_CHARS);
		assert.ok(out.includes("- entry 199 with"), "the latest entry is kept");
		assert.ok(!out.includes("- entry 000 with"), "the oldest entry is cut first");
		assert.ok(out.includes("... (earlier entries omitted"), "the cut is marked");
		// Everything before the nudge is whole lines from the log, never a fragment.
		const body = out.slice(0, out.indexOf("\n\n... (earlier entries omitted"));
		for (const line of body.split("\n").slice(1)) {
			assert.ok(/^- entry \d{3} with enough text to fill the line$/.test(line), `not a whole log line: ${JSON.stringify(line)}`);
		}
	});
});
