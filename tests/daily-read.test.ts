import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { cleanup, makeTempDir, writeFile } from "./helpers.ts";

let tmpDir = "";
let savedEnv: NodeJS.ProcessEnv = {};
let loadCount = 0;

beforeEach(() => {
	tmpDir = makeTempDir();
	savedEnv = { ...process.env };
	for (const key of Object.keys(process.env)) {
		if (key.startsWith("PI_")) delete process.env[key];
	}
	process.env.PI_MEMORY_DIR = tmpDir;
	process.env.PI_TIMEZONE = "UTC";
});

afterEach(() => {
	for (const key of Object.keys(process.env)) {
		if (!(key in savedEnv)) delete process.env[key];
	}
	Object.assign(process.env, savedEnv);
	cleanup(tmpDir);
	delete (globalThis as any).__piMemSystemSection;
});

async function loadTools(): Promise<Map<string, any>> {
	const tools = new Map<string, any>();
	const fakePi = {
		on: () => {},
		registerTool: (tool: any) => tools.set(tool.name, tool),
	};
	const mod = await import(`../index.ts?daily-read=${++loadCount}`);
	mod.default(fakePi);
	return tools;
}

function resultText(result: any): string {
	return result.content.map((part: any) => part.text).join("");
}

describe("memory_read daily logs", () => {
	it("rejects path traversal instead of reading outside the daily directory", async () => {
		writeFile(path.join(tmpDir, "outside.md"), "outside daily");
		const tools = await loadTools();
		const result = await tools.get("memory_read").execute("call", {
			target: "daily",
			date: "../outside",
		});

		assert.match(resultText(result), /Invalid date/);
		assert.doesNotMatch(resultText(result), /outside daily/);
	});

	it("rejects an impossible calendar date", async () => {
		const tools = await loadTools();
		const result = await tools.get("memory_read").execute("call", {
			target: "daily",
			date: "2026-02-30",
		});

		assert.match(resultText(result), /Invalid date/);
	});

	it("reads a valid dated log", async () => {
		writeFile(path.join(tmpDir, "daily", "2026-01-02.md"), "valid daily");
		const tools = await loadTools();
		const result = await tools.get("memory_read").execute("call", {
			target: "daily",
			date: "2026-01-02",
		});

		assert.match(resultText(result), /valid daily/);
	});
});
