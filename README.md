# Central Proc

**The one where your AI agents hang out.** Central Proc is a local coffeehouse dashboard and command-line runner for Antigravity, Codex, Claude Code, and Grok. The Orange Couch shows who’s busy and which plans have room. The Chalkboard and Table connect a prompt to the workers it reached. Order Up starts or resumes work from one place.

Central Proc uses the CLIs and subscriptions you already have. It runs in your browser with zero runtime npm dependencies, no build step, and no database service.

## Dashboard

- **Coffeehouse floor.** The original pixel-art lounge shows friends at work or on a coffee break. Hover for the current model and quota. Click a character or their roster entry to focus their sessions. The lounge collapses from its header.
- **Session Story Map.** Orchestrated sessions open in Graph view with grouped worker branches and a summary of the session. Switch to Timeline any time. Select a node to open its prompt, response, tools, and token usage in the inspector.
- **Model pools.** Model menus use the installed CLI catalogs and observed session models. Tags from `$` to `$$$$` are relative tiers inferred from model names. Available plans and quota readings appear separately. Antigravity refreshes its catalog in the background and uses observed models while discovery is unavailable.
- **Order Up.** Choose an orchestrator, coder, QA reviewer, and optional scout. Your browser remembers the lineup. Orchestrate Team prepends the previewed `cproc run` contract. Use a Direct target to send work to a single slot. QA audits use the read-only preset.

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
node bin/central-proc.mjs status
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
cproc run codex --cwd . --prompt "Outline a test plan for this project" --out plan.md
cproc run claude --cwd . --brief review.md --parent SESSION_ID --role reviewer
cproc run grok --cwd . --resume SESSION_ID --prompt "Summarize the remaining questions"
```

`run` streams native output to the terminal and dashboard. `--out` writes the final response when the CLI emits one, with captured stdout as a fallback. Safe mode is the default and selects the agent’s read-only or planning preset. Auto uses the agent’s automation preset. `--permission yolo` is available through the CLI and enables the selected agent’s bypass mode. Agents interpret their own permission settings.

`status --json` includes rolling 5h, 24h, and 7d token totals, cache hit ratios, known plan windows and reset times, active orders, and `recommendedNext`. The ranking favors idle agents, then compares each agent’s tightest current quota. Antigravity reads `agy usage` and ranks using the current model’s quota family. Codex quotas come from its latest recorded rate limits. Claude and Grok show available local token records and can use a configured quota hook.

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

Projects can set `displayName`, `color`, `role`, `defaultModel`, `enabled`, and `isOrchestrator`. Configure `extraArgs` and `quotaCommand` in the global `~/.central-proc/friends.json`. A `quotaCommand` array can supply an executable and arguments for Antigravity, Claude, or Grok. Its stdout should use one tab-separated row per window with category, label, percentage, and ISO reset time. Use a label such as `5h Remaining` for remaining quota or `5h Used` for consumed quota. The dashboard refreshes quota commands at most once a minute.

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
- **Correlator** links recorded dispatches first, then explicit session IDs in tool output or task logs, then normalized prompt fingerprints within the same workspace and time window. Ambiguous fingerprints are skipped. Workers whose runs overlap are grouped together.
- **Usage and dispatch** compute cache, burn, and quota metrics, and launch the native CLIs with structured output. Runs are recorded in `runs.jsonl` and `run-logs/` in the Central Proc directory.
- **HTTP and dashboard** use a loopback API, event-stream updates, and vanilla JavaScript. The main API surfaces are `/api/status`, `/api/snapshot`, `/api/models`, `/api/sessions/:agent/:id`, and `/api/events`. The models endpoint returns pools keyed by agent, and status and snapshot include the pool on each friend.

## Security and privacy

Central Proc reads supported transcript and task formats from disk. It skips credential files and secret directories and has no telemetry. Existing prompts, tool output, paths, and local run logs can contain sensitive information. Anyone with dashboard API access can view that data and dispatch work in listed workspaces.

The server binds to loopback by default and requires a Bearer token for every API route when a token is configured. The dashboard asks for the token and keeps it in memory. Task-log reads are confined to recognized Antigravity task locations, with traversal, redirected paths, and hard links rejected.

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

- **Custom & Community Agents:** Zero-code custom agent entries in `~/.central-proc/friends.json` + one-file adapter registry for CLIs like Pi / OMP, JetBrains Junie, OpenCode, Gemini CLI, and Aider.
- **Decision Model Gates:** Optional fast, low-cost routing and review-tier judgment gates for cross-plan token optimization.

## License & Trademarks

Central Proc is licensed under the [MIT License](LICENSE).

Central Proc is an independent open-source project and is not affiliated with, sponsored by, or endorsed by Google (Antigravity / Gemini), OpenAI (Codex), Anthropic (Claude Code), xAI (Grok), JetBrains (Junie), or Warner Bros. All pixel art and interface assets in this repository are original.
