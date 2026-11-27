import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { searchMemory, ensureDirs, SEARCH_MAX_QUERY_TERMS, SEARCH_MAX_FILE_MATCHES, SEARCH_MAX_FILES_READ } from "../lib.ts";
import { makeTempDir, cleanup, makeConfig } from "./helpers.ts";

let tmpDir: string;
beforeEach(() => { tmpDir = makeTempDir(); });
afterEach(() => { cleanup(tmpDir); });

describe("searchMemory reads the daily directory newest first", () => {
	it("keeps the newest daily logs inside the file budget", () => {
		const config = makeConfig(tmpDir);
		ensureDirs(config);
		// One day past the read budget: reading oldest first would drop the newest
		// log, which is the one a question about recent activity needs.
		const count = SEARCH_MAX_FILES_READ + 1;
		const dateOf = (i: number) => new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
		for (let i = 0; i < count; i++) {
			const marker = i === 0 ? "oldestmarker" : i === count - 1 ? "newestmarker" : `day${i}`;
			fs.writeFileSync(path.join(config.dailyDir, `${dateOf(i)}.md`), `- ${marker} entry\n`);
		}

		const result = searchMemory(config, "oldestmarker newestmarker", 10);
		const files = result.lineResults.map(r => r.file);

		assert.ok(files.includes(`daily/${dateOf(count - 1)}.md`), "the newest daily log is read");
		assert.ok(!files.includes(`daily/${dateOf(0)}.md`), "the oldest daily log falls outside the budget");
	});
});

/**
 * 2026-11-01 canary on a production machine: bootstrap recall ran searchMemory
 * on every prompt. That machine's .pi-mem.json lists "catchup" in searchDirs,
 * and the catchup tree holds hundreds of day folders with thousands of files.
 * The search read every file fully and kept one hit object for every matching
 * line in the whole tree before truncating to 8, and the SDK wrapper (200 MB
 * heap) died with "JavaScript heap out of memory" ~8s into the turn.
 *
 * A memory search must stay bounded no matter how large the archive is.
 */
describe("searchMemory stays bounded on a large catchup archive", () => {
	it("returns quickly with bounded memory when a large tree matches on every line", () => {
		const config = makeConfig(tmpDir, { searchDirs: ["catchup"] });
		ensureDirs(config);
		const root = path.join(config.memoryDir, "catchup");
		// 60 days x 40 files x 40 lines, every line contains the query term:
		// 96k matching lines, far past both the file and candidate budgets.
		const line = "lunch with the team about the quarterly plan and the lunch budget\n";
		const body = line.repeat(40);
		for (let d = 0; d < 60; d++) {
			const day = path.join(root, `2026-${String(1 + (d % 12)).padStart(2, "0")}-${String(1 + (d % 28)).padStart(2, "0")}-${d}`);
			fs.mkdirSync(day, { recursive: true });
			for (let f = 0; f < 40; f++) fs.writeFileSync(path.join(day, `${String(f).padStart(4, "0")}_chat_lunch-${f}.md`), body);
		}

		const before = process.memoryUsage().heapUsed;
		const started = Date.now();
		const result = searchMemory(config, "lunch", 8);
		const elapsedMs = Date.now() - started;
		const grewBytes = process.memoryUsage().heapUsed - before;

		assert.equal(result.lineResults.length, 8);
		assert.ok(elapsedMs < 4000, `search took ${elapsedMs}ms`);
		// 96k matching lines existed; the search must not have materialised them.
		assert.ok(grewBytes < 40 * 1024 * 1024, `heap grew ${Math.round(grewBytes / 1024 / 1024)}MB during search`);
		assert.ok(result.fileMatches.length <= SEARCH_MAX_FILE_MATCHES, `fileMatches should be capped, got ${result.fileMatches.length}`);
	});

	it("bounds the term count so a prompt-sized query cannot pin the main thread", () => {
		const config = makeConfig(tmpDir, { searchDirs: ["catchup"] });
		ensureDirs(config);
		const root = path.join(config.memoryDir, "catchup", "2026-11-01");
		fs.mkdirSync(root, { recursive: true });
		const body = Array.from({ length: 400 }, (_, i) => `note line ${i} about project alpha and the budget review\n`).join("");
		for (let f = 0; f < 100; f++) fs.writeFileSync(path.join(root, `${String(f).padStart(4, "0")}_chat_x-${f}.md`), body);

		// ~20k distinct words, like a cron prompt carrying a day of catchup content.
		const query = Array.from({ length: 20000 }, (_, i) => `word${i}xq`).join(" ") + " budget";
		const started = Date.now();
		const result = searchMemory(config, query, 8);
		const elapsedMs = Date.now() - started;
		assert.ok(elapsedMs < 4000, `search took ${elapsedMs}ms`);
		assert.ok(SEARCH_MAX_QUERY_TERMS <= 32, "term mask is a 32-bit integer");
		// The query is truncated after SEARCH_MAX_QUERY_TERMS tokens, so the
		// trailing real word is not searched; that is the accepted trade-off.
		assert.equal(result.lineResults.length, 0);
	});
});
