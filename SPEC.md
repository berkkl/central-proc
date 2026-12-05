# Central Proc (`cproc`) — V1 Specification

> **The One Where Your AI Agents Hang Out.**  
> A radically simple, cross-platform (macOS + Windows + Linux) local multi-agent observatory, token-efficiency board, and lightweight control plane for **Antigravity (`agy`)**, **OpenAI Codex (`codex`)**, **Claude Code (`claude`)**, and **Grok (`grok`)**.

---

## 1. Philosophy (Anti-Overengineering Contract)

Central Proc combines three specific lessons:
1. **Pi Agent minimalism:** Tiny, auditable TypeScript core. Zero `node-pty`, zero Electron, zero native C++ addons, zero database servers, zero hidden mega-prompts, **zero runtime npm dependencies** (pure Node.js >= 22.6 built-ins + erasable TypeScript).
2. **Zero-credential cross-plan quota awareness:** Reads your existing CLI subscriptions directly from local session files and native CLI usage output (`agy usage`, Codex rollout `rate_limits`, Claude/Grok JSONL token/cache metrics). Never reads or exposes `auth.json`, `.credentials.json`, API keys, or secrets.
3. **Cozy *Friends* coffeehouse legibility:** A warm, high-contrast dashboard with "The Orange Couch" status strip, a lightweight zero-dependency pixel-art `<canvas>` Coffeehouse Floor, the 3-pane Communication Flow & Deep Inspector, and the "Order Up" composer.

**Hard complexity budget:** Keep total backend + CLI source clean, modular, and readable (~1,500–2,500 LOC total across well-factored files). Do not invent unnecessary abstractions, DI containers, ORMs, or plugin engines.

---

## 2. Public Open-Source Hygiene (Non-Negotiable)

This repository will be published publicly on GitHub:
- **Zero hardcoded personal paths, usernames, account IDs, or project names** anywhere in source, docs, or tests (always resolve dynamically via `os.homedir()`, `process.env`, and runtime discovery).
- **Never read or log credential files** (`auth.json`, `.credentials.json`, secrets dirs).
- **Localhost-only by default** (`127.0.0.1:4310`). Optional `--host 0.0.0.0 --token <secret>` enables LAN/Tailscale viewing (e.g., watching Windows runs from a MacBook) with Bearer token enforcement on all `/api/*` routes.
- **Cross-platform by construction:** All paths use `path.join` / `os.homedir()`, file reads tolerate Windows active writer locks (Node `fs.readFileSync` / `fs.openSync('r')`), and CLI binary discovery + spawning work identically on `win32`, `darwin`, and `linux`.

---

## 3. Core Architecture & Components

### A. Cross-Platform Config & Friends Registry (`friends.json`)
- Global config stored in `~/.central-proc/friends.json` (auto-created with sensible defaults if absent), optionally overridden by `.central-proc.json` in a project root.
- Each friend is a configurable specialist (Pi-style specialization):
  - `antigravity` — *The Organizer* (default role: `orchestrator`, accent: `#1f8a70`)
  - `codex` — *The Builder* (default role: `coder`, accent: `#d96b38`)
  - `claude` — *The Critic* (default role: `reviewer`, accent: `#e9b44c`)
  - `grok` — *The Wildcard* (default role: `scout`, accent: `#a688fa`)
- Each friend config supports: `displayName`, `role`, `defaultModel`, `extraArgs`, `enabled`, `isOrchestrator`. Any friend can be switched to Orchestrator at runtime.

### B. Passive Local Log Adapters (Zero Setup Required)
All adapters cache parsed sessions by `(mtimeMs, size)` and tolerate partially-written JSONL lines while an agent is actively running:

1. **Antigravity (`~/.gemini/antigravity-cli/`)**:
   - Scans `brain/<session-id>/.system_generated/logs/transcript.jsonl`.
   - Parses `USER_INPUT` (stripping `<USER_REQUEST>`/`<ADDITIONAL_METADATA>` envelopes), `PLANNER_RESPONSE` (`model`, `input_tokens`, `cache_read_tokens`, `output_tokens`, `thinking`, `content`, `tool_calls`), `GENERIC`, and `SYSTEM_MESSAGE` (extracting background `taskId`, `taskLogPath`, `durationSec`, and `session id: <uuid>` from tool outputs/task logs).
   - Live quota: runs `agy usage` (cached 60s, non-blocking, gracefully degraded if unavailable) and parses tab-separated rows (`Category \t Window Label \t XX% \t ISO-reset`).
   - Also reads `tasks/task-*.log` on demand for live streaming output of background commands.

2. **Codex (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`)**:
   - Parses `session_meta` (`id`, `cwd`, `timestamp`, `model`), `turn_context`, `response_item` (`message`, `function_call`, `custom_tool_call`, outputs), `event_msg` (`user_message`, `agent_message`, `item_completed`, `task_started`, `task_complete`, `token_count`), and `token_usage_record`.
   - Live quota: extracts latest `event_msg:token_count` -> `payload.rate_limits` (`primary`, `secondary`, `used_percent`, `window_minutes`, `resets_at`, `plan_type`).

3. **Claude Code (`~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`)**:
   - Parses `user` (prompts + `tool_result`), `assistant` (`model`, `text`, `thinking`, `tool_use`, `usage` including `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`, `thinking_tokens`), and `attachment` (`model` identity, `total_tokens_reminder`).
   - Watching `.jsonl` directly gives real-time turn/tool visibility even when `claude -p` buffers stdout!

4. **Grok (`~/.grok/sessions/<encoded-cwd>/<session-id>/`)**:
   - Parses `summary.json`, `chat_history.jsonl`, and `events.jsonl` cleanly; ready whenever installed/used.

### C. Orchestrator-Agnostic Correlator (Communication Flow Stitching)
Automatically builds **Parent Turn → Child Worker Session** delegation edges regardless of which agent orchestrated:
1. **Exact Dispatch ID (`dispatched`):** Runs launched via `cproc run` or the dashboard composer record exact `parentSessionId` / `childSessionId` in `~/.central-proc/runs.jsonl`.
2. **Exact Session ID (`exact-id`):** Matches `session id: <uuid>` found in parent tool output or background task logs directly to the child session.
3. **Prompt Fingerprint + Window (`prompt-match`):** Extracts referenced prompt files (e.g., `-PromptFile`, `Get-Content`, stdin redirection) or command prompt text and compares the first 240 normalized characters in the same workspace. A child can start from 15 seconds before the tool call to 60 seconds after the task finished, or up to 600 seconds after the tool call when its finish time is unavailable.
4. **Parallel Grouping:** Sibling delegations spawned from the same parent turn render side-by-side in the UI (e.g., parallel Codex + Claude plan reviews).

### D. Token-Efficiency & Cross-Plan Optimization Engine
For every agent and session, compute:
- **Live Plan Quotas:** Exact remaining `%` + reset countdown where available (Antigravity `agy usage`, Codex `rate_limits`, optional configurable quota hook command in `friends.json` for Claude/Grok).
- **Rolling Burn Windows:** `5h`, `24h`, and `7d` token totals (`input`, `cacheRead`, `cacheWrite`, `output`, `reasoning`) + **Cache Hit Ratio (`cacheRead / (input + cacheRead)`)**.
- **Headroom Recommendation (`recommendedNext`):** Ranks installed agents by remaining quota headroom & current idle state so both the human and an orchestrator calling `cproc status --json` know who has room before delegating.
- **Token-Efficiency Hints (Per Session / Delegation):** Flags concrete, actionable smells (no vanity scores):
  - Low cache hit (`< 40%` on multi-turn sessions)
  - Heavy prompt handoff (`> 12k chars` sent to a worker when file references would suffice)
  - Long silent/retry loop (`> 25` tool calls or error retries in one turn)

### E. Pi-Style Universal CLI (`cproc`)
1. `cproc` (or `cproc serve`) — Starts the local HTTP + SSE server (`--port 4310`, `--host 127.0.0.1`, `--token <secret>`, `--no-open`) and opens the browser.
2. `cproc status [--json]` — Prints a crisp terminal table (or JSON for orchestrator agents!) of installed friends, active runs, live plan quotas, 5h/7d token burn, cache hit %, and headroom ranking.
3. `cproc run <agent> --cwd <dir> [--brief <file> | --prompt <text>] [--out <file>] [--model <m>] [--role <label>] [--parent <sessionId>] [--resume <id>] [--permission safe|auto|yolo]` —
   - Cross-platform universal runner replacing ad-hoc scripts like `run_agent.ps1` across Windows & macOS.
   - Uses native structured streaming flags (`agy -p --output-format stream-json`, `codex exec --json`, `claude -p --output-format stream-json --verbose`, `grok`), logs correlation metadata to `~/.central-proc/runs.jsonl`, writes `--out` if requested, and streams live progress to both stdout and the dashboard.

### F. Hybrid Coffeehouse Web UI (`web/`)
Built with clean semantic HTML + CSS + modular vanilla ES modules (zero frontend bundler required, instant startup, zero build step):
- **Palette & Aesthetic:** Warm Greenwich Village coffeehouse at night — deep espresso canvas, roasted-bean cards, velvet burnt-orange couch accents, emerald-teal & latte-gold highlights, cream text, subtle custom inline SVG coffee-cup avatars (100% original, zero copyrighted assets).
- **Top Strip — "The Orange Couch":** 4 compact live friend cards showing status badge (`Brewing`, `Coding`, `Reviewing`, `Sipping`), active model, live elapsed timer, plan quota gauge(s) with reset countdown, and 5h/7d token + cache-hit pill. Click a friend to filter or switch active Orchestrator.
- **Left Pane — "The Chalkboard" (Sessions & Projects):** Search + Project filter + Agent filter + "Orchestrated only" toggle. Shows parent sessions with child-agent badges (e.g., `2 Codex · 1 Claude`) and standalone sessions.
- **Center Pane — "The Table" (Communication Flow):** Linear timeline of the selected thread:
  - **You** prompt bubble →
  - **Orchestrator** response card (collapsible thinking, compact tool pills, clean Markdown rendering) →
  - **Delegation Cards** (`Orchestrator → Codex / Claude / Grok`), rendered side-by-side when launched in parallel, showing exact prompt preview, live status/duration, tool count, token/cache efficiency badge, and final verdict preview.
- **Right Pane — Deep Inspector:** Tabs for **Prompt**, **Response** (rendered Markdown), **Tools & Live Log** (tails active task logs!), and **Tokens & Efficiency** (full breakdown + waste flags).
- **Bottom Bar — "Order Up" Control Plane Composer:**
  - Pick **Orchestrator** (default `Antigravity`, swappable anytime), **Workspace**, **Session** (`New` or `Continue selected`), **Model** (optional override), and **Permission mode** (`Safe` default / `Auto`).
  - Live headroom hint bar right above the input ("Headroom: Codex 95% weekly · Antigravity 61% 5h").
  - Send (`Ctrl+Enter`), see live streaming output immediately, and click **Stop** to cleanly terminate an in-flight run.
- **Live Updates:** Server-Sent Events (`/api/events`) pushes incremental updates whenever local session files change or a dispatched run emits output (debounced, low CPU).

---

## 4. Verification Requirements (Milestone 1 Gate)

1. `node --test tests/*.test.ts` passes 100% with synthetic fixtures (zero dependence on developer's real personal logs in unit tests):
   - Adapter tests for Antigravity (`transcript.jsonl` + `agy usage` parser), Codex (`rollout-*.jsonl` + `rate_limits`), Claude (`projects/*.jsonl`), and Grok (`summary.json` + `chat_history.jsonl`).
   - Correlator tests verifying `exact-id`, `dispatched`, and `prompt-match` parent→child stitching + parallel delegation grouping.
   - Usage & token-efficiency tests (5h/24h/7d rolling windows, cache hit %, waste hints, headroom ranking).
   - HTTP server & auth token tests (loopback default, Bearer token rejection/acceptance, REST endpoints + SSE).
   - Static hygiene test asserting zero personal paths/usernames/secrets anywhere in the repo.
2. Live smoke test on this machine:
   - `node bin/central-proc.mjs status` prints real discovered agents & live quotas without errors.
   - Start server, hit `/api/snapshot` and `/api/sessions/:agent/:id`, verify real Antigravity → Codex/Claude stitching works on live local sessions, then cleanly shut down.
