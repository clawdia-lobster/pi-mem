import { describe, it, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeTempDir, cleanup } from "./helpers.ts";
import { DAILY_BLOCK_MAX_CHARS, MEMORY_BLOCK_MAX_CHARS, todayStr, yesterdayStr } from "../lib.ts";

/**
 * Context modes are implemented entirely in the before_agent_start handler:
 *   system-lean (default) - two stable cached sections (memory, context files),
 *                           daily logs on demand
 *   system                - the same sections + a fresh one-shot daily tail
 *   full                  - the legacy frozen snapshot in the system prompt
 *   off                   - nothing
 * Each case loads index.ts with its own memory dir, because the extension reads
 * PI_MEMORY_DIR once at module load.
 */

type Handlers = Record<string, Function[]>;

const TODAY = todayStr("UTC");
const YESTERDAY = yesterdayStr("UTC");

let tmpDir: string;
let loadCount = 0;

beforeEach(() => { tmpDir = makeTempDir(); });
afterEach(() => { cleanup(tmpDir); });
after(() => { delete (globalThis as any).__piMemSystemSection; });

function seedMemory(content = "# Long-term memory\n- Works at Northwind Labs as senior product designer.\n"): string {
	fs.mkdirSync(tmpDir, { recursive: true });
	fs.writeFileSync(path.join(tmpDir, "MEMORY.md"), content, "utf-8");
	return tmpDir;
}

function writeConfig(config: Record<string, unknown>): void {
	fs.writeFileSync(path.join(tmpDir, ".pi-mem.json"), JSON.stringify(config), "utf-8");
}

function writeDaily(date: string, content: string): void {
	fs.mkdirSync(path.join(tmpDir, "daily"), { recursive: true });
	fs.writeFileSync(path.join(tmpDir, "daily", `${date}.md`), content, "utf-8");
}

/** Load the extension against tmpDir with the given .pi-mem.json already written. */
async function loadExtension(): Promise<Handlers> {
	const saved = { ...process.env };
	for (const key of Object.keys(process.env)) if (key.startsWith("PI_")) delete process.env[key];
	process.env.PI_MEMORY_DIR = tmpDir;
	process.env.PI_TIMEZONE = "UTC";
	const handlers: Handlers = {};
	const fakePi: any = {
		on: (name: string, fn: Function) => { (handlers[name] ??= []).push(fn); },
		registerTool: () => {},
	};
	try {
		const mod = await import(`../index.ts?case=${++loadCount}`);
		mod.default(fakePi);
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	}
	return handlers;
}

function handler(handlers: Handlers, name: string): Function {
	const list = handlers[name];
	assert.ok(list && list.length === 1, `expected exactly one ${name} handler, got ${list?.length ?? 0}`);
	return list[0];
}

function startEvent(sections: Record<string, string> = {}): any {
	return { type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "BASE PROMPT", systemPromptOptions: { sections } };
}

function injectedTail(message: any): string {
	return String(message.content).replace(/^<pi-mem-injected>\n/, "").replace(/\n<\/pi-mem-injected>$/, "");
}

describe("context mode: system-lean (default)", () => {
	it("puts condensed MEMORY.md and the house rules in the cached section and injects nothing per turn", async () => {
		seedMemory();
		writeDaily(TODAY, "- Booked the dentist for Thursday.\n");
		const handlers = await loadExtension();

		const event = startEvent();
		const result = await handler(handlers, "before_agent_start")(event, {});

		const section = event.systemPromptOptions.sections.pi_mem_memory;
		assert.ok(typeof section === "string" && section.includes("Northwind Labs"), "durable memory in the section");
		assert.ok(section.includes("- Decisions, preferences, and durable facts -> MEMORY.md"), "house rules present");
		assert.ok(section.includes("Unresolved action items you own"));
		assert.ok(!section.includes("things to fix later or keep in mind"));
		assert.ok(section.includes("Scratchpad is NOT auto-loaded. Use memory_read(target='scratchpad') to fetch it when needed."));
		assert.ok(section.includes("### Daily Log Rule"), "Daily Log Rule carried into the section");
		assert.ok(section.includes("memory_read(target='daily')"), "directive names the on-demand daily read");
		assert.ok(section.includes("not injected automatically"), "directive says the log is not injected");
		assert.ok(!section.includes("dentist"), "the daily log itself is not in the section");

		assert.strictEqual(result.message, undefined, "system-lean injects no per-turn message");
		assert.strictEqual(result.systemPrompt, undefined, "system-lean does not replace the system prompt");
		assert.strictEqual(result.systemPromptOptions, event.systemPromptOptions, "mutates the options object it returns");
	});

	it("keeps the section byte-identical across turns even after a daily log is written", async () => {
		seedMemory();
		const handlers = await loadExtension();
		const h = handler(handlers, "before_agent_start");

		const first = startEvent();
		await h(first, {});
		writeDaily(TODAY, "- Something happened mid-session.\n");
		const second = startEvent();
		await h(second, {});

		assert.strictEqual(
			second.systemPromptOptions.sections.pi_mem_memory,
			first.systemPromptOptions.sections.pi_mem_memory,
			"a stable section keeps the prompt prefix cacheable",
		);
	});

	it("creates the section on the event's own options object when the host passes none", async () => {
		seedMemory();
		const handlers = await loadExtension();
		const event: any = { type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "BASE", systemPromptOptions: {} };
		const options = event.systemPromptOptions;

		let result: any;
		assert.doesNotThrow(() => { result = handler(handlers, "before_agent_start")(event, {}); });
		result = await result;
		assert.strictEqual(event.systemPromptOptions, options, "the event's options object is mutated, not replaced");
		assert.strictEqual(result.systemPromptOptions, options, "the same object comes back");
		assert.ok(event.systemPromptOptions.sections.pi_mem_memory.includes("Northwind Labs"), "section written through the event's own options");
	});

	it("still carries the house rules when MEMORY.md is absent", async () => {
		const handlers = await loadExtension();
		const event = startEvent();
		await handler(handlers, "before_agent_start")(event, {});
		const section = event.systemPromptOptions.sections.pi_mem_memory;
		assert.ok(section.includes("- Decisions, preferences, and durable facts -> MEMORY.md"), "directive alone is never empty");
		assert.ok(!section.includes("STORED MEMORY ABOUT THE USER"), "no memory block when there is no memory file");
	});
});

describe("context mode: system", () => {
	it("puts the stable section in the cache and today's and yesterday's logs in a fresh message", async () => {
		writeConfig({ contextMode: "system" });
		seedMemory();
		writeDaily(TODAY, "- Booked the dentist for Thursday.\n");
		writeDaily(YESTERDAY, "- Fixed the connect button.\n");
		const handlers = await loadExtension();

		const event = startEvent();
		const result = await handler(handlers, "before_agent_start")(event, {});

		const section = event.systemPromptOptions.sections.pi_mem_memory;
		assert.ok(section.includes("Northwind Labs"), "durable memory in the cached section");
		assert.ok(section.includes("appended fresh at the end of each turn"), "system directive describes the per-turn tail");
		assert.ok(!section.includes("dentist"), "the daily log is not part of the cached section");

		assert.ok(result.message, "system mode injects a per-turn message");
		assert.strictEqual(result.message.customType, "pi-mem-injected");
		assert.strictEqual(result.message.display, false, "the injected tail is hidden from the UI");
		const content = String(result.message.content);
		assert.ok(content.startsWith("<pi-mem-injected>\n") && content.endsWith("\n</pi-mem-injected>"), "wrapped for identification");
		const tail = injectedTail(result.message);
		assert.ok(tail.includes("dentist"), "today's log present");
		assert.ok(tail.includes("connect button"), "yesterday's log present");
		assert.ok(!tail.includes("Northwind Labs"), "MEMORY.md is not repeated in the per-turn message");
	});

	it("re-reads the daily log each turn, so a mid-session write appears on the next turn", async () => {
		writeConfig({ contextMode: "system" });
		seedMemory();
		writeDaily(TODAY, "- First entry.\n");
		const handlers = await loadExtension();
		const h = handler(handlers, "before_agent_start");

		const first = await h(startEvent(), {});
		assert.ok(injectedTail(first.message).includes("First entry"));

		fs.appendFileSync(path.join(tmpDir, "daily", `${TODAY}.md`), "- Written mid-session.\n");
		const second = await h(startEvent(), {});
		assert.ok(injectedTail(second.message).includes("Written mid-session"), "fresh tail, not a session snapshot");
	});

	it("skips the message when the condensed tail is unchanged since the last turn", async () => {
		writeConfig({ contextMode: "system" });
		seedMemory();
		writeDaily(TODAY, "- First entry.\n");
		const handlers = await loadExtension();
		const h = handler(handlers, "before_agent_start");

		const first = await h(startEvent(), {});
		assert.ok(first.message, "the first turn injects the tail");
		const second = await h(startEvent(), {});
		assert.strictEqual(second.message, undefined, "an identical tail is not repeated into the history");

		fs.appendFileSync(path.join(tmpDir, "daily", `${TODAY}.md`), "- Second entry.\n");
		const third = await h(startEvent(), {});
		assert.ok(third.message, "a changed tail is injected again");
	});

	it("resets the unchanged-tail suppression on session_start", async () => {
		writeConfig({ contextMode: "system" });
		seedMemory();
		writeDaily(TODAY, "- First entry.\n");
		const handlers = await loadExtension();
		const h = handler(handlers, "before_agent_start");
		await h(startEvent(), {});

		await handler(handlers, "session_start")({}, { hasUI: false });
		const afterRestart = await h(startEvent(), {});
		assert.ok(afterRestart.message, "a new session injects the tail even though the log is unchanged");
	});

	it("caps the tail at 2000 chars, keeps the latest entries and points at memory_read", async () => {
		writeConfig({ contextMode: "system" });
		seedMemory();
		const lines = Array.from({ length: 300 }, (_, i) => `- ${String(i).padStart(3, "0")} something that happened during the day, in some detail`).join("\n");
		writeDaily(TODAY, lines);
		writeDaily(YESTERDAY, lines);
		const handlers = await loadExtension();

		const result = await handler(handlers, "before_agent_start")(startEvent(), {});
		const tail = injectedTail(result.message);
		assert.ok(tail.length <= DAILY_BLOCK_MAX_CHARS, `tail is ${tail.length} chars`);
		assert.ok(tail.includes("... (earlier entries omitted"), "truncation marked");
		assert.ok(tail.includes("memory_read(target='daily')"), "points at the full day");
		assert.ok(tail.includes("- 299 something"), "the latest entry is kept");
		assert.ok(!tail.includes("- 000 something"), "the oldest entry is cut first");
	});

	it("injects the section alone when both daily logs are empty", async () => {
		writeConfig({ contextMode: "system" });
		seedMemory();
		const handlers = await loadExtension();
		const event = startEvent();
		const result = await handler(handlers, "before_agent_start")(event, {});
		assert.ok(event.systemPromptOptions.sections.pi_mem_memory.includes("Northwind Labs"));
		assert.strictEqual(result.message, undefined, "no empty wrapper message");
	});
});

describe("context files (system and system-lean)", () => {
	function seedContextFiles(): void {
		fs.writeFileSync(path.join(tmpDir, "SOUL.md"), "Soul content.\n", "utf-8");
		fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "Agent rules.\n", "utf-8");
	}

	it("puts each configured context file in its own cached section, in configured order", async () => {
		writeConfig({ contextFiles: ["SOUL.md", "AGENTS.md"] });
		seedMemory();
		seedContextFiles();
		const handlers = await loadExtension();

		const event = startEvent();
		await handler(handlers, "before_agent_start")(event, {});

		assert.strictEqual(
			event.systemPromptOptions.sections.pi_mem_context_files,
			"## SOUL.md\n\nSoul content.\n\n## AGENTS.md\n\nAgent rules.",
			"one `## <filename>` block per file, matching the snapshot's shape",
		);
		assert.ok(
			!event.systemPromptOptions.sections.pi_mem_memory.includes("Soul content"),
			"context files are a separate section, not charged to the memory budget",
		);
	});

	it("keeps the context-file section byte-identical across turns", async () => {
		writeConfig({ contextFiles: ["SOUL.md"] });
		seedMemory();
		seedContextFiles();
		const handlers = await loadExtension();
		const h = handler(handlers, "before_agent_start");

		const first = startEvent();
		await h(first, {});
		writeDaily(TODAY, "- Something happened mid-session.\n");
		const second = startEvent();
		await h(second, {});

		assert.strictEqual(
			second.systemPromptOptions.sections.pi_mem_context_files,
			first.systemPromptOptions.sections.pi_mem_context_files,
			"a stable section keeps the prompt prefix cacheable",
		);
		assert.ok(!second.systemPromptOptions.sections.pi_mem_context_files.includes("mid-session"), "no daily log in the section");
	});

	it("skips missing and empty files, and drops the section when none remain", async () => {
		writeConfig({ contextFiles: ["MISSING.md", "EMPTY.md"] });
		seedMemory();
		fs.writeFileSync(path.join(tmpDir, "EMPTY.md"), "   \n \n", "utf-8");
		const handlers = await loadExtension();

		const event = startEvent({ pi_mem_context_files: "stale section from an earlier turn" });
		await handler(handlers, "before_agent_start")(event, {});

		assert.strictEqual(event.systemPromptOptions.sections.pi_mem_context_files, undefined, "no empty section, no stale one");
		assert.ok(event.systemPromptOptions.sections.pi_mem_memory.includes("Northwind Labs"), "the memory section is unaffected");
	});
});

describe("host with no systemPromptOptions (pre-sections runtime)", () => {
	function promptEvent(): any {
		return { type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "BASE PROMPT" };
	}

	it("appends the memory text and the context files to the system prompt", async () => {
		writeConfig({ contextFiles: ["SOUL.md"] });
		seedMemory();
		fs.writeFileSync(path.join(tmpDir, "SOUL.md"), "Soul content.", "utf-8");
		const handlers = await loadExtension();

		const result = await handler(handlers, "before_agent_start")(promptEvent(), {});

		assert.ok(result.systemPrompt.startsWith("BASE PROMPT\n\n"), "appended to the prompt it was given");
		assert.ok(result.systemPrompt.includes("Northwind Labs"), "condensed MEMORY.md present");
		assert.ok(result.systemPrompt.includes("- Decisions, preferences, and durable facts -> MEMORY.md"), "house rules present");
		assert.ok(result.systemPrompt.includes("## SOUL.md\n\nSoul content."), "context files present");
		assert.strictEqual(result.systemPromptOptions, undefined, "no options to hand back on a sections-less host");
	});

	it("still injects the per-turn daily tail in system mode", async () => {
		writeConfig({ contextMode: "system" });
		seedMemory();
		writeDaily(TODAY, "- Booked the dentist for Thursday.\n");
		const handlers = await loadExtension();

		const result = await handler(handlers, "before_agent_start")(promptEvent(), {});

		assert.ok(result.systemPrompt.includes("Northwind Labs"));
		assert.ok(injectedTail(result.message).includes("dentist"), "the daily tail survives the fallback");
	});

	it("injects nothing in off mode", async () => {
		writeConfig({ contextMode: "off" });
		seedMemory();
		const handlers = await loadExtension();

		const result = await handler(handlers, "before_agent_start")(promptEvent(), {});

		// A sections-less host has no options to delete a section from: nothing
		// left for the handler to do, so it returns undefined rather than a stub.
		assert.strictEqual(result, undefined);
	});
});

describe("context mode: full (legacy frozen snapshot)", () => {
	it("reproduces the snapshot shape and keeps it identical after a mid-session write", async () => {
		writeConfig({ contextMode: "full", contextFiles: ["SOUL.md"] });
		seedMemory();
		fs.writeFileSync(path.join(tmpDir, "SOUL.md"), "Soul content", "utf-8");
		writeDaily(TODAY, "- Today's entry.\n");
		writeDaily(YESTERDAY, "- Yesterday's entry.\n");
		const handlers = await loadExtension();
		await handler(handlers, "session_start")({}, { hasUI: false });
		const h = handler(handlers, "before_agent_start");

		const first = await h(startEvent(), {});
		assert.ok(first.systemPrompt.startsWith("BASE PROMPT\n\n## Memory\n"), "appended under the ## Memory heading");
		const snapshotPart = first.systemPrompt.slice(first.systemPrompt.indexOf("\n\n## Memory\n"));
		assert.ok(!/\n# Memory\n/.test(snapshotPart), "the snapshot carries no body-level # Memory heading");
		assert.ok(!first.systemPrompt.startsWith("# Memory"), "the prompt does not begin with a second Memory heading");
		for (const expected of ["## SOUL.md", "## MEMORY.md (long-term)", `## Daily log: ${TODAY} (today)`, `## Daily log: ${YESTERDAY} (yesterday)`, "### Daily Log Rule"]) {
			assert.ok(first.systemPrompt.includes(expected), `missing ${expected}`);
		}
		assert.strictEqual(first.message, undefined, "full mode does not add a per-turn message");
		assert.strictEqual(first.systemPromptOptions, undefined, "full mode does not touch prompt sections");

		fs.appendFileSync(path.join(tmpDir, "daily", `${TODAY}.md`), "- Written mid-session.\n");
		const second = await h(startEvent(), {});
		assert.strictEqual(second.systemPrompt, first.systemPrompt, "the snapshot stays frozen for the session");
		assert.ok(!second.systemPrompt.includes("Written mid-session"));
	});
});

describe("context mode: off", () => {
	it("injects nothing and drops stale sections", async () => {
		writeConfig({ contextMode: "off" });
		seedMemory();
		writeDaily(TODAY, "- Today's entry.\n");
		const handlers = await loadExtension();

		const event = startEvent({
			pi_mem_memory: "stale section from an earlier turn",
			pi_mem_context_files: "stale context files from an earlier turn",
		});
		const result = await handler(handlers, "before_agent_start")(event, {});
		assert.strictEqual(event.systemPromptOptions.sections.pi_mem_memory, undefined, "stale section removed");
		assert.strictEqual(event.systemPromptOptions.sections.pi_mem_context_files, undefined, "stale context-file section removed");
		assert.strictEqual(result.message, undefined);
		assert.strictEqual(result.systemPrompt, undefined);
		assert.strictEqual((globalThis as any).__piMemSystemSection, undefined, "no section published to hosts");
	});
});

describe("condensed memory section", () => {
	it("hard-cuts an oversized MEMORY.md at a line boundary with a pointer to memory_read(target='long_term')", async () => {
		const line = "- A durable fact about the user that takes up some room on the line.\n";
		seedMemory(line.repeat(400));
		const handlers = await loadExtension();

		const event = startEvent();
		await handler(handlers, "before_agent_start")(event, {});
		const section = event.systemPromptOptions.sections.pi_mem_memory;
		// The condensed body is budgeted; the one-line header above it is not.
		const memoryPart = section
			.slice(0, section.indexOf("\n\n- Decisions"))
			.replace(/^STORED MEMORY[^\n]*\n/, "");

		assert.ok(memoryPart.length <= MEMORY_BLOCK_MAX_CHARS, `memory block is ${memoryPart.length} chars`);
		assert.ok(memoryPart.includes("... (long-term memory continues"), "ellipsis marks the cut");
		assert.ok(memoryPart.includes("memory_read(target='long_term')"), "points at the full file");
		const kept = memoryPart.slice(0, memoryPart.indexOf("...")).trimEnd();
		assert.ok(kept.endsWith("on the line."), `kept part ends mid-line: ...${kept.slice(-40)}`);
	});
});

describe("__piMemSystemSection", () => {
	it("is a live getter of the cached section in system-lean, reflecting later memory writes", async () => {
		seedMemory();
		await loadExtension();
		const published = (globalThis as any).__piMemSystemSection;
		assert.ok(typeof published === "string" && published.includes("Northwind Labs"));

		fs.appendFileSync(path.join(tmpDir, "MEMORY.md"), "- Daughter Nalini turns 8 on December 9.\n");
		assert.ok(((globalThis as any).__piMemSystemSection as string).includes("Nalini"), "getter re-reads the file on access");
	});

	it("is undefined in full mode", async () => {
		writeConfig({ contextMode: "full" });
		seedMemory();
		await loadExtension();
		assert.strictEqual((globalThis as any).__piMemSystemSection, undefined);
	});
});

describe("handler registration", () => {
	it("registers no context handler: injection happens only in before_agent_start", async () => {
		seedMemory();
		const handlers = await loadExtension();
		assert.strictEqual(handlers.context, undefined, "the context event must not be used");
		assert.ok(handlers.before_agent_start, "before_agent_start carries every mode");
	});
});
