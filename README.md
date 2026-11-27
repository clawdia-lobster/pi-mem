<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT" /></a>
  <a href="https://www.npmjs.com/package/@askjo/pi-mem"><img src="https://img.shields.io/npm/v/@askjo/pi-mem" alt="npm version" /></a>
  <a href="https://github.com/jo-inc/pi-mem/stargazers"><img src="https://img.shields.io/github/stars/jo-inc/pi-mem" alt="GitHub stars" /></a>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="logo-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="logo.png" />
    <img src="logo.png" alt="pi-mem" width="300" />
  </picture>
</p>
<h1 align="center">pi-mem</h1>
<p align="center"><em>surprisingly useful daily memory for the <a href="https://pi.dev/">pi</a> coding agent</em></p>
<p align="center"><sub><a href="https://pradeep.md/2026/02/11/pi-mem.html">Read the blog post</a></sub></p>

---

<p align="center"><sub>Inspired by <a href="https://openclaw.ai">OpenClaw</a>'s approach to agent memory.</sub></p>

## Layout

Memory files live under `~/.pi/agent/memory/` (override with `PI_MEMORY_DIR`):

| Path | Purpose |
|------|---------|
| `MEMORY.md` | Curated long-term memory (decisions, preferences, durable facts) |
| `SCRATCHPAD.md` | Checklist of things to keep in mind / fix later |
| `daily/YYYY-MM-DD.md` | Daily append-only log (today and yesterday reach the model per the context mode below) |
| `notes/*.md` | LLM-created files (lessons, self-review, reference material, etc.) |

Identity and behavioral files (e.g. `SOUL.md`, `AGENTS.md`, `HEARTBEAT.md`) can also live in the memory directory and be injected via `PI_CONTEXT_FILES`. They are injected in `full` mode only: in `system` and `system-lean` the cached section carries `MEMORY.md` alone, and such files are reached with `memory_read(target='file')`.

## Tools

| Tool | Description |
|------|-------------|
| `memory_write` | Write to `long_term` (MEMORY.md), `daily` (today's log), or `note` (notes/filename). Supports `append` and `overwrite` modes. |
| `memory_read` | Read MEMORY.md (`long_term`), SCRATCHPAD.md (`scratchpad`), daily logs (`daily`), notes (`note`), any root file (`file`), or list everything (`list`). |
| `memory_search` | Search across all files: filenames and content. Case-insensitive, whole-word and stem-tolerant (`show` matches `shows` and `showed`, never `no` inside `know`). Stopwords are dropped when the query has a content word. Results are ranked by how rare each query word is in the archive, so one distinctive word outranks several common ones; a file whose name matches ranks above content-only hits. The scan is bounded in files, lines and query terms, so it stays fast on large archives. |
| `scratchpad` | Manage a checklist: `add`, `done`, `undo`, `clear_done`, `list`. |

## Context Injection

What reaches the model, and where, is set by `contextMode`:
`PI_MEMORY_CONTEXT_MODE` in the environment, or `contextMode` in `.pi-mem.json`.
Every mode injects from the `before_agent_start` handler,
which fires exactly once per user turn.
The `context` event is deliberately unused:
it fires before every LLM call, including tool-result continuations,
so anything appended there would repeat within a turn.

### `system-lean` (default)

One stable, condensed memory section in the cached system prompt:
`MEMORY.md`, cut at a line boundary near 3K tokens with a pointer to
`memory_read(target='long_term')`, plus the house instructions.
Nothing is injected per turn, so a long session replays no extra context.
Today's and yesterday's daily logs are read on demand with
`memory_read(target='daily')`.

### `system`

The same cached section, plus today's and yesterday's daily logs
as a fresh one-shot message on every turn.
The two logs share a 2000-character budget that keeps the latest entries;
a truncated log carries a pointer to `memory_read(target='daily')`.
Choose this when the model must see today's activity without being asked.

### `full`

The legacy behaviour: a frozen snapshot captured at `session_start`
(files in `PI_CONTEXT_FILES`, `MEMORY.md`, today's and yesterday's daily logs)
appended to the system prompt, identically on every turn.
Writes during a session appear only in the next session.

### `off`

Nothing is injected. The memory tools still work.

`SCRATCHPAD.md` is never auto-injected in any mode:
use `memory_read(target='scratchpad')` or the `scratchpad` tool.
Files in `notes/` and older daily logs are not injected either:
reach them with `memory_search` and `memory_read`.

Hosts that build their own system prompt can read the cached section from
`globalThis.__piMemSystemSection`, a live getter present in `system` and
`system-lean` and `undefined` otherwise.

## Configuration

Settings can be configured via environment variables or a `.pi-mem.json` file in the memory directory. Environment variables take precedence over file values.

### .pi-mem.json

Place a `.pi-mem.json` in your memory directory (default `~/.pi/agent/memory/.pi-mem.json`):

```json
{
  "contextFiles": ["SOUL.md", "AGENTS.md"],
  "contextMode": "system-lean",
  "autocommit": true
}
```

### Environment variables

Environment variables override `.pi-mem.json` values when set.

| Env Var | Default | Description |
|---------|---------|-------------|
| `PI_MEMORY_DIR` | `~/.pi/agent/memory/` | Root directory for all memory files |
| `PI_DAILY_DIR` | `$PI_MEMORY_DIR/daily/` | Directory for daily logs |
| `PI_CONTEXT_FILES` | *(empty)* | Comma-separated list of extra files to inject in `full` mode (e.g. `SOUL.md,AGENTS.md,HEARTBEAT.md`). Ignored in the other modes. |
| `PI_SEARCH_DIRS` | *(empty)* | Comma-separated list of subdirectories (relative to `PI_MEMORY_DIR`) to include in `memory_search`. Searched recursively one level deep. |
| `PI_MEMORY_CONTEXT_MODE` | `system-lean` | How memory reaches the model: `system-lean`, `system`, `full` or `off`. See Context Injection. Unknown values fall back to `system-lean`. |
| `PI_AUTOCOMMIT` | `false` | When `1` or `true`, auto-commit to git after every write |
| `PI_TIMEZONE` | `TZ`, then `UTC` | IANA timezone used for daily log filenames and today/yesterday context windows. Invalid values fall back to `UTC`. |

## Dashboard Widget

A scratchpad widget is shown on session start and switch. It reads
`SCRATCHPAD.md` fresh on each render, so it always reflects the current open
items. Collapsed state shows the count; expanded state lists the items.

## Related

- **[pi-reflect](https://github.com/jo-inc/pi-reflect)** — Self-improving reflection engine for pi. Analyzes recent conversations and iterates on memory, behavioral rules, and identity files. Pairs naturally with pi-mem.

## Installation

```bash
pi install git:github.com/jo-inc/pi-mem
```

## License

MIT

## Pi Ecosystem

| Package | Description |
|---------|-------------|
| [pi-reflect](https://github.com/jo-inc/pi-reflect) | Self-improving behavioral files |
| [pi-boss](https://github.com/skyfallsin/pi-boss) | Multi-agent orchestration via tmux |
| [pi-room](https://github.com/skyfallsin/pi-room) | Multi-agent awareness and coordination |
| [pi-vertex-anthropic](https://github.com/skyfallsin/pi-vertex-anthropic) | Claude via Google Cloud Vertex AI |
| [pi-skill-posthog](https://github.com/skyfallsin/pi-skill-posthog) | PostHog analytics skill for pi agents |
