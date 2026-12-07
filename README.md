# Central Proc

**The one where your AI agents hang out.** Central Proc is a local coffeehouse dashboard and command-line runner with native adapters for Antigravity, Codex, Claude Code, and Grok and support for custom CLIs. The Orange Couch shows who’s busy and which plans have room. The Chalkboard and Table connect a prompt to the workers it reached. Order Up starts or resumes work from one place.

![Central Proc coffeehouse lounge with live AI agents working and delegating](assets/demo.gif)

Central Proc uses the CLIs and subscriptions you already have. It runs in your browser with zero runtime npm dependencies, no build step, and no database service.

## Dashboard

- **Coffeehouse floor.** The original pixel-art lounge shows friends at work or on a coffee break. Hover for the current model and quota. Click a character or their roster entry to focus their sessions. The lounge collapses from its header.
- **Chalkboard.** Expand a parent session’s worker group to see indented Coder, QA, and Scout rows. Use **Child of** in the Chalkboard, Story Map header, or Inspector to jump to the parent. Context continuations appear as separate sessions with a **Continued from** link.
- **Session Story Map.** Graph and Timeline group parallel workers, including live and cross-workspace delegations. Select a node to inspect its prompt, answer, tools, and usage. Graph turns show fresh tokens and estimated cost.
- **Cost breakdown.** Chalkboard and Story Map cards show estimated API-equivalent value. **Deep Inspector → Tokens & Efficiency** lists input, cache reads, cache writes, output, and savings from cache reads. Estimates use observed token records and model-family rates.
- **Session titles.** Central Proc derives a local title from the opening prompt. Use **Rename** to save your own title. Pick a `$` utility model in **Friends & Setup** to enable **Auto-title** and **Title recent**. Models run only when requested. Saved titles persist in `~/.central-proc/titles.json`.
- **Project handoffs.** Open **Handoff** next to Graph and Timeline, write your brief, and click **Save handoff**. This works without installing any skills. By default, the panel saves to `.central-proc/handoff.md`. You can also import an existing project handoff, generate an update with a configured model, or select **Attach Handoff** on a new order.
- **Optional handoff skills.** If a session uses `load-handoff` or `save-handoff`, the panel opens the same `handoffs/<name>.md` file and refreshes when it changes. Without a recorded name, the panel follows `handoffs/LATEST` if it points to an existing core brief.
- **Model pools.** Model menus use the installed CLI catalogs and observed session models. Tags from `$` to `$$$$` are relative tiers inferred from model names. Available plans and quota readings appear separately. Antigravity refreshes its catalog in the background and uses observed models while discovery is unavailable.
- **Order Up.** Choose an orchestrator, coder, QA reviewer, and optional scout. Lineup changes are remembered in your browser for each workspace. Use **Save lineup to project** to write `.central-proc/project.json`. Orchestrate Team prepends the previewed `cproc run` contract. Use a Direct target to send work to a single slot. QA audits use the read-only preset.
- **Continue a session.** Use the action beside Graph and Timeline or at the bottom of the Table. Order Up selects the session’s friend and workspace. Continue with Context starts a linked fresh session with an excerpt of the opening goal and latest response.
- **Friends & Setup.** Check which CLIs Central Proc can find, edit global friend settings, or add a custom CLI from an editable starter preset.

## Quickstart

### 1. Set up your agent CLIs
Central Proc observes and runs the terminal coding CLIs you already subscribe to — no separate API keys or cloud accounts needed. Install and sign in to **at least one** supported CLI:

| Agent | CLI binary | Local session directory | Quota & models |
| --- | --- | --- | --- |
| **Antigravity** | `agy` | `~/.gemini/antigravity-cli` | Live `agy usage` + `agy models` |
| **OpenAI Codex** | `codex` | `~/.codex/sessions` | Live rollout `rate_limits` + `models_cache.json` |
| **Claude Code** | `claude` | `~/.claude/projects` | Local token/cache burn + CLI aliases & observed models |
| **Grok CLI** | `grok` | `~/.grok/sessions` | Local token burn + `models_cache.json` |

Verify what Central Proc detects on your machine:

```sh
node bin/central-proc.mjs doctor
```

### 2. Launch the dashboard
Central Proc supports Node.js 22.6 and later. Node 22.18+, Node 23.6+, or Node 26 can run the TypeScript tests directly. On earlier supported versions, set `NODE_OPTIONS=--experimental-strip-types` for the test command. The CLI enables type stripping automatically when needed.

**macOS or Linux**

```sh
# From the Central Proc checkout
node bin/central-proc.mjs
```

**Windows PowerShell**

```powershell
# From the Central Proc checkout
node .\bin\central-proc.mjs
```

The dashboard opens at `http://127.0.0.1:4310`. Use `--no-open` to keep it in the terminal. Use `npm link` from the checkout to put `cproc` on PATH. If PowerShell selects an npm PowerShell shim, run `cproc.cmd` or use the direct Node command.

## CLI

```sh
cproc status
cproc status --json
cproc doctor
cproc run codex --cwd . --prompt "Outline a test plan for this project" --out plan.md
cproc run claude --cwd . --brief review.md --parent SESSION_ID --role reviewer
cproc run grok --cwd . --resume SESSION_ID --prompt "Summarize the remaining questions"
```

`run` streams native output to the terminal and dashboard. `--out` writes the final response when the CLI emits one, with captured stdout as a fallback. Safe mode is the default and selects the agent’s read-only or planning preset. Auto uses the agent’s automation preset. `--permission yolo` is available through the CLI and enables the selected agent’s bypass mode. Agents interpret their own permission settings.

`status` shows 5h and 7d estimated costs. `status --json` adds exact estimates, cache savings, and fresh token counts to each 5h, 24h, and 7d window. It also includes cache hit ratios, known plan windows and reset times, active orders, and `recommendedNext`. The ranking favors idle agents, then compares each agent’s tightest current quota. Antigravity ranks using the current model’s quota family. Codex quotas come from its latest recorded rate limits.

## Configuration

The first launch creates `~/.central-proc/friends.json`. A project can override friend settings in its root `.central-proc.json` under a `friends` object.

```json
{
  "friends": {
    "codex": { "isOrchestrator": true, "role": "Reviewer" },
    "claude": { "enabled": false }
  }
}
```

Projects can set `displayName`, `color`, `role`, `defaultModel`, and `isOrchestrator` for globally configured friends, and can disable them with `enabled: false`. Global `~/.central-proc/friends.json` also accepts `cli`, `extraArgs`, `quotaCommand`, and per-model `pricing`. For pricing, map each model ID to USD-per-million values for `inputPerM`, `cacheReadPerM`, `cacheWritePerM`, and `outputPerM`. A `quotaCommand` array can supply an executable and arguments for Antigravity, Claude, Grok, or a custom friend. Its stdout should use one tab-separated row per window with category, label, percentage, and ISO reset time.

Open **Friends & Setup → + Add Friend** to add a preset for OMP, Pi, Junie, OpenCode, Gemini CLI, or Aider, or configure any custom CLI. Use an executable name on PATH or an absolute executable path. Set `promptMode` to `stdin`, `arg` for a positional prompt, or `flag` with `promptFlag` for a named prompt. Safe and Direct QA orders require custom `safeArgs` that select a read-only mode. An absolute `sessionsDir` enables passive discovery of JSONL logs. Native continuation requires both `resumeFlag` and a captured CLI session ID. Use stdin or a native executable for Windows prompts containing line breaks or shell metacharacters.

| Environment override | Default location |
| --- | --- |
| `CENTRAL_PROC_ANTIGRAVITY_DIR` | `~/.gemini/antigravity-cli` |
| `CENTRAL_PROC_CODEX_DIR` | `~/.codex` |
| `CENTRAL_PROC_CLAUDE_DIR` | `~/.claude` |
| `CENTRAL_PROC_GROK_DIR` | `~/.grok` |
| `CENTRAL_PROC_DIR` | `~/.central-proc` |

Agent directory overrides select where Central Proc reads transcripts. Configure the native CLIs separately if they should write to different locations.

## How it works

- **Adapters** read each CLI’s local session format and cache parsed results by file modification time and size. Grok also supplies per-turn metrics through its optional `usage.json`. Readers tolerate unfinished JSONL records. Large logs retain a bounded header and recent tail, so older history and burn totals can be incomplete.
- **Correlator** links recorded dispatches first, then explicit session IDs in tool output or task logs, then prompt fingerprints within the target workspace and time window. It reads task logs while workers run and recognizes workspace changes in shell calls.
- **Usage and dispatch** compute cache, burn, and quota metrics, and launch the native CLIs with structured output. Runs are recorded in `runs.jsonl` and `run-logs/` in the Central Proc directory.
- **HTTP and dashboard** use a loopback API, event-stream updates, and vanilla JavaScript. The main API surfaces are `/api/status`, `/api/snapshot`, `/api/models`, `/api/sessions/:agent/:id`, and `/api/events`. The models endpoint returns pools keyed by agent, and status and snapshot include the pool on each friend.

## Security and privacy

Central Proc reads supported transcript and task formats from disk. It skips credential files and secret directories and has no telemetry. Existing prompts, tool output, paths, and local run logs can contain sensitive information. Anyone with dashboard API access can view that data and dispatch work in listed workspaces.

The server binds to loopback by default and requires a Bearer token for every API route when a token is configured. The dashboard asks for the token and keeps it in memory. Task logs and project handoffs are confined to known locations. Handoff writes reject traversal, symlinks, junctions, and hard links. Existing `HANDOFF.md` and `docs/HANDOFF.md` files are read-only import sources.

For remote viewing, set `CPROC_TOKEN` in the server’s environment and use a trusted encrypted network or an HTTPS reverse proxy. The built-in server speaks HTTP. The environment variable takes precedence over `--token` and keeps the token out of command-line process listings.

```sh
cproc serve --host 0.0.0.0 --no-open
```

## Tests

```sh
node --test tests/*.test.ts
```

The tests use synthetic local fixtures and mock CLI processes.

## Roadmap

- **Decision Model Gates:** Optional fast, low-cost routing and review-tier judgment gates for cross-plan token optimization.

## License & Trademarks

Central Proc is licensed under the [MIT License](LICENSE).

Central Proc is an independent open-source project and is not affiliated with, sponsored by, or endorsed by Google (Antigravity / Gemini), OpenAI (Codex), Anthropic (Claude Code), xAI (Grok), JetBrains (Junie), or Warner Bros. All pixel art and interface assets in this repository are original.
