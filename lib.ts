/**
 * Pure logic extracted from the memory extension for testability.
 * No pi API dependencies — just file I/O and string manipulation.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

// --- Config ---

/**
 * How durable memory and daily logs reach the model. Every mode except `off`
 * injects through the `before_agent_start` handler.
 *
 * - `system-lean` (default): one stable section in the cached system prompt;
 *   daily logs are read on demand with memory_read(target='daily').
 * - `system`: the same stable section, plus today's and yesterday's daily logs
 *   as a fresh one-shot message on every turn.
 * - `full`: the legacy frozen snapshot injected into the system prompt on every
 *   turn (context files + MEMORY.md + today/yesterday logs).
 * - `off`: inject nothing.
 */
export type ContextMode = "system" | "system-lean" | "full" | "off";

/** Default context mode: the one with zero per-turn injection. */
export const DEFAULT_CONTEXT_MODE: ContextMode = "system-lean";

function isContextMode(value: unknown): value is ContextMode {
	return value === "system" || value === "system-lean" || value === "full" || value === "off";
}

export interface MemoryConfig {
	memoryDir: string;
	memoryFile: string;
	scratchpadFile: string;
	dailyDir: string;
	notesDir: string;
	contextFiles: string[];
	searchDirs: string[];
	autocommit: boolean;
	timezone: string;
	contextMode: ContextMode;
}

export interface FileConfig {
	dailyDir?: string;
	contextFiles?: string[];
	searchDirs?: string[];
	autocommit?: boolean;
	contextMode?: ContextMode;
}

export function loadConfigFile(memoryDir: string): FileConfig {
	const configPath = path.join(memoryDir, ".pi-mem.json");
	try {
		const raw = fs.readFileSync(configPath, "utf-8");
		try {
			const parsed = JSON.parse(raw);
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
			const result: FileConfig = {};
			if (typeof parsed.dailyDir === "string") result.dailyDir = parsed.dailyDir;
			if (Array.isArray(parsed.contextFiles)) result.contextFiles = parsed.contextFiles.filter((s: unknown) => typeof s === "string");
			if (Array.isArray(parsed.searchDirs)) result.searchDirs = parsed.searchDirs.filter((s: unknown) => typeof s === "string");
			if (typeof parsed.autocommit === "boolean") result.autocommit = parsed.autocommit;
			if (isContextMode(parsed.contextMode)) result.contextMode = parsed.contextMode;
			return result;
		} catch (parseErr: any) {
			console.warn(`Invalid JSON in ${configPath}: ${parseErr.message}`);
			return {};
		}
	} catch (readErr: any) {
		if (readErr.code === 'ENOENT') return {};
		console.warn(`Cannot read ${configPath}: ${readErr.message}`);
		return {};
	}
}

function parseCommaSeparated(value: string | undefined): string[] | undefined {
	if (value === undefined) return undefined;
	const items = value.split(",").map(f => f.trim()).filter(Boolean);
	return items;
}

export function resolveHomeDir(
	env: Record<string, string | undefined> = process.env,
	fallback = os.homedir(),
): string {
	return env.HOME ?? fallback;
}

export function resolveAgentDir(
	env: Record<string, string | undefined> = process.env,
	fallbackHome = os.homedir(),
): string {
	return env.PI_CODING_AGENT_DIR ?? path.join(resolveHomeDir(env, fallbackHome), ".pi", "agent");
}

function filterMemoryPaths(memoryDir: string, values: string[], kind: string): string[] {
	return values.filter((value) => {
		if (value.length === 0) return false;
		if (safeResolvePath(memoryDir, value)) return true;
		console.warn(`Ignoring ${kind} outside memory directory: ${value}`);
		return false;
	});
}

export function buildConfig(env: Record<string, string | undefined> = process.env): MemoryConfig {
	const memoryDir = env.PI_MEMORY_DIR ?? path.join(resolveAgentDir(env), "memory");

	// Load config.json from memory dir (env vars override file values)
	const fileConfig = loadConfigFile(memoryDir);

	const dailyDir = env.PI_DAILY_DIR ?? fileConfig.dailyDir ?? path.join(memoryDir, "daily");
	const contextFiles = filterMemoryPaths(memoryDir, parseCommaSeparated(env.PI_CONTEXT_FILES) ?? fileConfig.contextFiles ?? [], "context file");
	const searchDirs = filterMemoryPaths(memoryDir, parseCommaSeparated(env.PI_SEARCH_DIRS) ?? fileConfig.searchDirs ?? [], "search directory");
	const autocommit = env.PI_AUTOCOMMIT !== undefined
		? (env.PI_AUTOCOMMIT === "1" || env.PI_AUTOCOMMIT === "true")
		: (fileConfig.autocommit ?? false);
	const timezone = normalizeTimeZone(env.PI_TIMEZONE ?? env.TZ ?? "UTC");
	// An unknown value (mistyped env var or config file) falls back to the
	// default rather than silently choosing a mode the user did not ask for.
	const requestedContextMode = env.PI_MEMORY_CONTEXT_MODE ?? fileConfig.contextMode;
	const contextMode: ContextMode = isContextMode(requestedContextMode) ? requestedContextMode : DEFAULT_CONTEXT_MODE;

	return {
		memoryDir,
		memoryFile: path.join(memoryDir, "MEMORY.md"),
		scratchpadFile: path.join(memoryDir, "SCRATCHPAD.md"),
		dailyDir,
		notesDir: path.join(memoryDir, "notes"),
		contextFiles,
		searchDirs,
		autocommit,
		timezone,
		contextMode,
	};
}

function normalizeTimeZone(timeZone: string | undefined): string {
	const candidate = timeZone?.trim() || "UTC";
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(new Date());
		return candidate;
	} catch {
		return "UTC";
	}
}

// --- Date/time helpers ---

function localDateParts(date: Date, timeZone: string): { year: number; month: number; day: number } {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: normalizeTimeZone(timeZone),
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(date);
	const values = Object.fromEntries(parts.filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)]));
	return { year: values.year, month: values.month, day: values.day };
}

function formatDateParts(parts: { year: number; month: number; day: number }): string {
	return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

export function todayStr(timeZone = "UTC", now = new Date()): string {
	return formatDateParts(localDateParts(now, timeZone));
}

export function yesterdayStr(timeZone = "UTC", now = new Date()): string {
	return daysAgoStr(1, timeZone, now);
}

/** Get a date string N days ago from today. */
function daysAgoStr(n: number, timeZone = "UTC", now = new Date()): string {
	const parts = localDateParts(now, timeZone);
	const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day - n, 12, 0, 0, 0));
	return formatDateParts(localDateParts(shifted, timeZone));
}

export function nowTimestamp(): string {
	return new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, "");
}

export function shortSessionId(sessionId: string): string {
	return sessionId.slice(0, 8);
}

// --- File helpers ---

export function readFileSafe(filePath: string): string | null {
	try {
		return fs.readFileSync(filePath, "utf-8");
	} catch (e: any) {
		if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') {
			console.warn(`Cannot read ${filePath}: ${e.message}`);
		}
		return null;
	}
}

export function isDailyDate(value: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const [year, month, day] = value.split("-").map(Number);
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function dailyPath(dailyDir: string, date: string): string {
	if (!isDailyDate(date)) throw new Error(`Invalid daily log date: ${date}; expected YYYY-MM-DD`);
	return path.join(dailyDir, `${date}.md`);
}

export function writeFileAtomic(filePath: string, data: string): void {
	const dir = path.dirname(filePath);
	const tmpPath = path.join(dir, `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	fs.writeFileSync(tmpPath, data, "utf-8");
	fs.renameSync(tmpPath, filePath);
}

/** Validate and normalize a relative file path within the memory directory. Returns null if path escapes memoryDir. */
export function safeResolvePath(memoryDir: string, filename: string): { resolved: string; normalized: string } | null {
	if (path.isAbsolute(filename)) return null;
	const root = path.resolve(memoryDir);
	const resolved = path.resolve(root, filename);
	const normalized = path.relative(root, resolved);
	if (normalized === ".." || normalized.startsWith(`..${path.sep}`) || path.isAbsolute(normalized)) return null;
	return { resolved, normalized: normalized || "." };
}

export interface MemoryReadResult {
	text: string;
	details: Record<string, unknown>;
}

export function readMemoryFile(config: MemoryConfig, filename: string): MemoryReadResult {
	const result = safeResolvePath(config.memoryDir, filename);
	if (!result) {
		return { text: `Invalid path: ${filename}`, details: { found: false, reason: "invalid_path" } };
	}
	const content = readFileSafe(result.resolved);
	if (content) {
		return { text: content, details: { path: result.resolved, filename: result.normalized } };
	}
	return { text: `File not found: ${result.normalized}`, details: { found: false, reason: "missing_file", filename: result.normalized } };
}

export function ensureDirs(config: MemoryConfig): void {
	fs.mkdirSync(config.memoryDir, { recursive: true });
	fs.mkdirSync(config.dailyDir, { recursive: true });
	fs.mkdirSync(config.notesDir, { recursive: true });
}

// --- Scratchpad ---

export interface ScratchpadItem {
	done: boolean;
	text: string;
	meta: string;
}

export function parseScratchpad(content: string): ScratchpadItem[] {
	const items: ScratchpadItem[] = [];
	const lines = content.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const match = line.match(/^- \[([ xX])\] (.+)$/);
		if (match) {
			let meta = "";
			for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
				if (lines[j].match(/^- \[([ xX])\] /)) break;
				if (lines[j].match(/^<!--.*-->$/)) {
					meta = lines[j];
					break;
				}
			}
			items.push({
				done: match[1].toLowerCase() === "x",
				text: match[2],
				meta,
			});
		}
	}
	return items;
}

export function toggleScratchpadItem(content: string, search: string, action: 'done' | 'undo'): string {
	const items = parseScratchpad(content);
	const needle = search.toLowerCase();
	const targetDone = action === 'done';

	const matchIndices: number[] = [];
	for (let i = 0; i < items.length; i++) {
		if (items[i].done !== targetDone && items[i].text.toLowerCase().includes(needle)) {
			matchIndices.push(i);
		}
	}

	if (matchIndices.length === 0) {
		throw new Error(`No matching ${targetDone ? "open" : "done"} item found for: "${search}"`);
	}

	if (matchIndices.length > 1) {
		const matchTexts = matchIndices.map(i => `- ${items[i].done ? '[x]' : '[ ]'} ${items[i].text}`).join('\n');
		throw new Error(`Ambiguous match: "${search}" matches ${matchIndices.length} items:\n${matchTexts}`);
	}

	items[matchIndices[0]].done = targetDone;
	return serializeScratchpad(items);
}

export function serializeScratchpad(items: ScratchpadItem[]): string {
	const lines: string[] = ["# Scratchpad", ""];
	for (const item of items) {
		if (item.meta) {
			lines.push(item.meta);
		}
		const checkbox = item.done ? "[x]" : "[ ]";
		lines.push(`- ${checkbox} ${item.text}`);
	}
	return lines.join("\n") + "\n";
}

// --- Memory snapshot builder ---

export function buildMemorySnapshot(config: MemoryConfig): string {
	ensureDirs(config);
	const sections: string[] = [];

	for (const fileName of config.contextFiles) {
		const resolved = safeResolvePath(config.memoryDir, fileName);
		if (!resolved) continue;
		const content = readFileSafe(resolved.resolved);
		if (content?.trim()) {
			sections.push(`## ${fileName}\n\n${content.trim()}`);
		}
	}

	const longTerm = readFileSafe(config.memoryFile);
	if (longTerm?.trim()) {
		sections.push(`## MEMORY.md (long-term)\n\n${longTerm.trim()}`);
	}

	const today = todayStr(config.timezone);
	const yesterday = yesterdayStr(config.timezone);

	const todayContent = readFileSafe(dailyPath(config.dailyDir, today));
	if (todayContent?.trim()) {
		sections.push(`## Daily log: ${today} (today)\n\n${todayContent.trim()}`);
	}

	const yesterdayContent = readFileSafe(dailyPath(config.dailyDir, yesterday));
	if (yesterdayContent?.trim()) {
		sections.push(`## Daily log: ${yesterday} (yesterday)\n\n${yesterdayContent.trim()}`);
	}

	if (sections.length === 0) {
		return "";
	}

	return sections.join("\n\n---\n\n");
}

// --- Context condensation ---

/** ~3K tokens: the budget for the stable memory block in the cached system prompt. */
export const MEMORY_BLOCK_MAX_TOKENS = 3000;
export const MEMORY_BLOCK_MAX_CHARS = MEMORY_BLOCK_MAX_TOKENS * 4;

export const MEMORY_READ_NUDGE =
	"... (long-term memory continues; read the full file with memory_read(target='long_term') before answering about the user when the detail you need is not above.)";

/**
 * Condense MEMORY.md for the cached system prompt: the whole file when it fits,
 * otherwise a hard cut at a line boundary with an ellipsis and a pointer to
 * memory_read. The file is chronological and later entries supersede earlier
 * ones, so the beginning is kept and the tail is what gets read on demand.
 */
export function condenseMemoryBody(body: string, maxChars: number = MEMORY_BLOCK_MAX_CHARS): string {
	const trimmed = body.trim();
	if (trimmed.length <= maxChars) return trimmed;
	const budget = maxChars - MEMORY_READ_NUDGE.length - 2;
	const cut = trimmed.lastIndexOf("\n", budget);
	const kept = (cut > 0 ? trimmed.slice(0, cut) : trimmed.slice(0, budget)).trimEnd();
	return `${kept}\n\n${MEMORY_READ_NUDGE}`;
}

/** Tight budget for the per-turn daily-log block in system mode. */
export const DAILY_BLOCK_MAX_CHARS = 2000;
export const DAILY_READ_NUDGE =
	"... (earlier entries omitted; read a full day with memory_read(target='daily') and pass date='YYYY-MM-DD' for another day.)";

/**
 * Condense today's and yesterday's daily logs for the per-turn message in
 * system mode: newest day first, and within a day the END is kept (the latest
 * entries), cut at a line boundary. Hard cap of DAILY_BLOCK_MAX_CHARS with an
 * ellipsis and a pointer to memory_read when anything was dropped.
 */
export function condenseDailyLogs(
	dates: { today: string; yesterday: string },
	logs: Record<string, string | undefined>,
	maxChars: number = DAILY_BLOCK_MAX_CHARS,
): string {
	const days = [dates.today, dates.yesterday]
		.map(date => ({ date, body: (logs[date] ?? "").trim() }))
		.filter(d => d.body);
	if (days.length === 0) return "";
	const heading = (date: string) => `## Daily log ${date}`;
	const full = days.map(d => `${heading(d.date)}\n${d.body}`).join("\n\n");
	if (full.length <= maxChars) return full;

	// Over budget: keep the tail of today first, then the tail of yesterday with
	// whatever remains, always ending on whole lines. `budget` carries every
	// character the result can use: each part costs its own length plus the blank
	// line that follows it, and the nudge costs its length plus the blank line
	// before it. Spending from one running total keeps the result within maxChars
	// by construction rather than by matching a subtraction against a join.
	let budget = maxChars - DAILY_READ_NUDGE.length - 2;
	const parts: string[] = [];
	for (const d of days) {
		const head = heading(d.date);
		const separatorCost = parts.length > 0 ? 2 : 0;
		const roomForBody = budget - separatorCost - head.length - 1;
		if (roomForBody < 1) break;
		let body = d.body;
		if (body.length > roomForBody) {
			const start = body.length - roomForBody;
			const nl = body.indexOf("\n", start);
			body = nl === -1 ? "" : body.slice(nl + 1);
			if (!body) break;
		}
		const part = `${head}\n${body}`;
		parts.push(part);
		budget -= separatorCost + part.length;
	}
	if (parts.length === 0) {
		// Nothing fit as whole lines (e.g. a single very long line with no later
		// newline). Still hand the model the pointer so it knows the day exists
		// and how to read it, as long as it fits.
		return DAILY_READ_NUDGE.length + 2 <= maxChars ? DAILY_READ_NUDGE : "";
	}
	return `${parts.join("\n\n")}\n\n${DAILY_READ_NUDGE}`;
}

// --- Search ---

const SEARCH_STOPWORDS = new Set([
	"a", "an", "the", "of", "to", "for", "and", "or", "in", "on", "at", "is",
	"are", "be", "was", "were", "with", "how", "what", "why", "when", "where",
	"do", "does", "did", "we", "i", "you", "it", "its", "this", "that", "these",
	"those", "as", "by", "from", "into", "about", "can", "could", "should",
	"would", "will", "has", "have", "had", "our", "my", "your",
	// Function words and request-speak that carry no memory signal. Left in,
	// they substring-matched across every daily log and buried real hits
	// (2026-11-01: "no", "only", "which", "want", "name", "tools", "memory").
	"no", "not", "yes", "only", "just", "which", "who", "whom", "whose", "want",
	"wanted", "need", "needed", "like", "liked", "name", "names", "couple",
	"few", "some", "any", "all", "one", "two", "me", "him", "her", "them", "us",
	"so", "if", "then", "than", "but", "also", "very", "more", "most", "much",
	"many", "there", "here", "now", "please", "tell", "say", "know", "think",
	"remember", "recall", "memory", "tools", "tool", "use", "using", "without",
	"quick", "check", "answer", "question", "asked", "ask", "exactly",
]);

// Words that never mean anything on their own, even in a bare query: a query
// made only of these carries no signal and retrieves nothing.
const SEARCH_SENTENCE_GLUE = new Set([
	"a", "an", "the", "of", "to", "for", "and", "or", "in", "on", "at", "is",
	"are", "be", "was", "were", "with", "how", "what", "why", "when", "where",
	"do", "does", "did", "we", "i", "you", "it", "its", "this", "that", "these",
	"those", "as", "by", "from", "into", "about", "can", "could", "should",
	"would", "will", "has", "have", "had", "our", "my", "your", "so", "if",
	"then", "than", "but", "also", "very", "too", "same", "here", "there",
	"right", "ok", "okay", "cool", "yes", "yeah", "yep", "sure", "thanks",
	"please", "me", "him", "her", "them", "us", "over", "just", "now",
]);

// Upper bound on distinct query terms. Each term is one regex run against
// every line of up to SEARCH_MAX_FILES_READ files on the main thread, so a
// query the size of a prompt (a 233k-character cron message was seen live on
// 2026-11-01) blocked the event loop for over 40 minutes. The per-term match
// mask is also a 32-bit integer, so term 33 would alias onto term 1.
export const SEARCH_MAX_QUERY_TERMS = 32;

/** searchMemory reads at most this many files per call; newer daily logs are read first. */
export const SEARCH_MAX_FILES_READ = 400;
/** searchMemory returns at most this many filename matches. */
export const SEARCH_MAX_FILE_MATCHES = 50;
/** searchMemory keeps at most this many matching lines before ranking; bounds memory on huge archives. */
export const SEARCH_MAX_CANDIDATE_LINES = 20000;
/** When a file's name matches the query, its first N non-empty lines are kept as candidates too. */
export const SEARCH_NAME_HIT_LEAD_LINES = 12;
/** A term matching at least this share of candidate lines carries no signal on its own. */
export const SEARCH_SIGNAL_MAX_SHARE = 0.5;
/** Below this many candidate lines the share test is skipped (tiny archives). */
export const SEARCH_SIGNAL_MIN_CANDIDATES = 40;

function stemToken(tok: string): string {
	// Fold simple plurals so "recording" ~ "recordings", "scope" ~ "scopes".
	if (tok.length > 3 && tok.endsWith("s") && !tok.endsWith("ss")) return tok.slice(0, -1);
	return tok;
}

function tokenizeQuery(query: string): string[] {
	const words = query
		.toLowerCase()
		.replace(/[^a-z0-9\s]+/g, " ")
		.split(/\s+/)
		.filter(t => t.length >= 2);
	// Drop stopwords only when a content word remains. A deliberate search for
	// "no name" or "memory" means those words; in a sentence they are noise.
	// Sentence glue ("same", "here", "right", "too") never counts as content,
	// even in a bare query: it distinguishes nothing.
	const content = words.filter(t => !SEARCH_STOPWORDS.has(t) && !SEARCH_SENTENCE_GLUE.has(t));
	const kept = content.length > 0 ? content : words.filter(t => !SEARCH_SENTENCE_GLUE.has(t));
	const seen = new Set<string>();
	const out: string[] = [];
	for (const t of kept) {
		const s = stemToken(t);
		if (!seen.has(s)) { seen.add(s); out.push(s); }
		if (out.length >= SEARCH_MAX_QUERY_TERMS) break;
	}
	return out;
}

export interface SearchResult {
	fileMatches: string[];
	lineResults: { file: string; line: number; text: string }[];
}

export interface SearchOptions {
	/** Skip MEMORY.md and the configured context files: they are already in the prompt. */
	excludeContextFiles?: boolean;
}

/**
 * Keyword search: the query is split into words, each matched case-insensitively
 * and independently. Lines are ranked by the rarity of the words they contain
 * (ties broken by file order then line number), then the top `maxResults` are
 * returned. A one-word query behaves like a whole-word match.
 */
export function searchMemory(config: MemoryConfig, query: string, maxResults: number = 20, options: SearchOptions = {}): SearchResult {
	const tokens = tokenizeQuery(query);
	const fileMatches: string[] = [];
	const fileMatchSet = new Set<string>();

	// A query made only of stopwords or punctuation carries no signal: return
	// nothing rather than whichever lines happen to share "same"/"here"/"right"
	// (seen live, 2026-11-01). Callers that want substring behaviour for a bare
	// single word still get it, since one real word is one token.
	const terms = tokens;
	if (terms.length === 0) return { fileMatches, lineResults: [] };
	const excluded = new Set<string>(options.excludeContextFiles ? ["MEMORY.md", ...config.contextFiles] : []);
	// Whole-word, stem-tolerant match: "show" matches "show"/"shows"/"showed",
	// never "no" in "know" or "name" in "filename".
	const matchers = terms.map(t => new RegExp(`(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[a-z]{0,3}(?=$|[^a-z0-9])`, "i"));

	// Two passes over the same bounded file budget: count how many lines each
	// term matches across the archive, then score lines by the rarity of the
	// terms they hit. A line matching one rare term ("crime") outranks a line
	// matching two common ones ("want", "show"). Lines from a file whose NAME
	// matches get a boost: the person titled it for exactly this lookup.
	type Hit = { file: string; line: number; text: string; mask: number; order: number; nameHit: boolean };
	const candidates: Hit[] = [];
	const termLineCounts = new Array<number>(terms.length).fill(0);
	let fileOrder = 0;
	let filesRead = 0;
	let budgetExhausted = false;

	function searchFile(filePath: string, displayName: string) {
		if (budgetExhausted) return;
		if (excluded.has(displayName)) return;
		const order = fileOrder++;
		const nameLower = displayName.toLowerCase().replace(/[-_./]+/g, " ");
		const nameHit = matchers.some(m => m.test(nameLower));
		if (nameHit && fileMatches.length < SEARCH_MAX_FILE_MATCHES && !fileMatchSet.has(displayName)) {
			fileMatchSet.add(displayName);
			fileMatches.push(displayName);
		}
		if (filesRead >= SEARCH_MAX_FILES_READ) { budgetExhausted = true; return; }
		filesRead++;
		const content = readFileSafe(filePath);
		if (!content) return;
		let lineNo = 0;
		let from = 0;
		while (from <= content.length) {
			const nl = content.indexOf("\n", from);
			const raw = nl === -1 ? content.slice(from) : content.slice(from, nl);
			lineNo++;
			let mask = 0;
			for (let i = 0; i < matchers.length; i++) {
				if (matchers[i].test(raw)) { mask |= 1 << i; termLineCounts[i]++; }
			}
			// A file whose NAME matched is about the query; keep its first lines
			// of content as candidates even when a line repeats no query word, so
			// the model sees what the note says, not just its heading.
			if ((mask !== 0 || (nameHit && lineNo <= SEARCH_NAME_HIT_LEAD_LINES && raw.trim() !== "")) && candidates.length < SEARCH_MAX_CANDIDATE_LINES) {
				candidates.push({ file: displayName, line: lineNo, text: raw.trimEnd(), mask, order, nameHit });
			}
			if (nl === -1) break;
			from = nl + 1;
		}
	}

	function searchDir(dir: string, prefix: string, newestFirst = false) {
		if (budgetExhausted) return;
		try {
			const names = fs.readdirSync(dir).filter(f => f.endsWith(".md")).sort();
			// The daily directory names files by date, so newest first keeps the
			// useful days inside the read budget once the archive outgrows it.
			const files = newestFirst ? names.reverse() : names;
			for (const f of files) {
				if (budgetExhausted) return;
				searchFile(path.join(dir, f), prefix ? `${prefix}/${f}` : f);
			}
		} catch {}
	}

	searchDir(config.memoryDir, "");
	searchDir(config.dailyDir, "daily", true);
	searchDir(config.notesDir, "notes");

	// Search extra dirs configured via PI_SEARCH_DIRS. Newest subdirectory first:
	// date-named folders are the usual layout for archived notes, and recent days
	// are the useful ones when the read budget runs out.
	for (const dirName of config.searchDirs) {
		if (budgetExhausted) break;
		const dirPath = path.join(config.memoryDir, dirName);
		try {
			const entries = fs.readdirSync(dirPath, { withFileTypes: true });
			const mdFiles = entries.filter(e => e.isFile() && e.name.endsWith(".md"));
			for (const f of mdFiles) {
				if (budgetExhausted) break;
				searchFile(path.join(dirPath, f.name), `${dirName}/${f.name}`);
			}
			const subDirs = entries.filter(e => e.isDirectory()).sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
			for (const sub of subDirs) {
				if (budgetExhausted) break;
				searchDir(path.join(dirPath, sub.name), `${dirName}/${sub.name}`);
			}
		} catch {}
	}

	// Inverse-frequency weight per term; a term that matched everywhere is
	// worth little, one that matched a handful of lines is worth a lot.
	const total = Math.max(1, candidates.length);
	const weights = termLineCounts.map(c => Math.log1p(total / Math.max(1, c)));
	// A term that matched most candidate lines distinguishes nothing. Lines
	// whose only matches are such terms are dropped, so "ok cool today" over a
	// pile of logs that all say "today" injects nothing (name hits are kept:
	// the person titled that file for this lookup).
	// Only relative: with a single term, or when every term is equally common,
	// the query means exactly what it says and all hits stand. A term is
	// uninformative only when it matched most candidates AND some other term
	// in the same query did not.
	const anyRare = termLineCounts.some(c => c / total < SEARCH_SIGNAL_MAX_SHARE);
	const informative = termLineCounts.map(c => terms.length === 1 || total < SEARCH_SIGNAL_MIN_CANDIDATES || !anyRare || c / total < SEARCH_SIGNAL_MAX_SHARE);
	// Lines of a name-matched file start at the value of one rare term.
	const nameFloor = Math.max(...weights, 0);
	const scored = candidates.flatMap(h => {
		let score = 0;
		let signal = h.nameHit;
		for (let i = 0; i < weights.length; i++) {
			if (!(h.mask & (1 << i))) continue;
			score += weights[i];
			if (informative[i]) signal = true;
		}
		if (!signal) return [];
		if (h.nameHit) score = score * 2 + nameFloor;
		return [{ ...h, score }];
	});
	// Rank: weighted score, then file order, then line number.
	scored.sort((a, b) => b.score - a.score || a.order - b.order || a.line - b.line);
	const lineResults = scored.slice(0, maxResults).map(({ file, line, text }) => ({ file, line, text }));
	return { fileMatches, lineResults };
}

// --- Git autocommit ---

// Best-effort single-file staging + commit. The tools know exactly which file
// they wrote, so stage only that path: `git add -A` walks the whole memory
// tree (slow on networked mounts) and is the source of index.lock races.
// Failures are silently skipped — the memory files themselves are the source
// of truth; git history is tracking only.
export function gitCommit(config: MemoryConfig, message: string, filePath: string): void {
	if (!config.autocommit) return;
	try {
		execFileSync("git", ["add", "--", filePath], { cwd: config.memoryDir, stdio: "ignore", timeout: 5000 });
		execFileSync("git", ["commit", "-m", message, "--allow-empty-message", "--no-verify"], { cwd: config.memoryDir, stdio: "ignore", timeout: 5000 });
	} catch {
		// git not available, not a repo, or transient failure — skip
	}
}
