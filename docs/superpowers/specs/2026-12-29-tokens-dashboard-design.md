# tokens: live OpenTUI token and quota dashboard

## Intent and Why

Provide a live-updating terminal dashboard (`tokens`) that displays remaining quota capacity and local token volume across the AI coding harnesses configured for the `a` launcher (`~/.config/agent-launcher/config.toml`). The dashboard replaces platform-specific menu-bar monitors (such as CodexBar) with a cross-platform Linux and macOS terminal view that can stay open in a multiplexer pane and automatically stays in sync as harnesses or models change in `a`.

## Goals, Non-Goals, and Anti-Goals

- **Goals:**
  - Read configured harnesses and models directly from `agent-launcher` (`AGENT_LAUNCHER_CONFIG` / `${XDG_CONFIG_HOME:-$HOME/.config}/agent-launcher/config.toml`) via `parseConfig` in `dot_config/agent-launcher/select.ts`.
  - Show 5-hour and weekly remaining capacity bars with reset countdowns for every supported configured harness (`agy`, `claude`, `codex`), plus a compact local token volume summary where available.
  - Refresh automatically on a timer without blocking the UI, support manual refresh (`r`), harness selection/detail inspection (`↑/↓` or `j/k`, `Enter`), and clean exit (`q` or `Ctrl+C`).
  - Degrade gracefully per harness: missing executables, unsupported harnesses, missing credentials, timeouts, or upstream errors MUST stay isolated to that harness and preserve its last known good reading with a staleness/error indicator.
  - Distribute and install via chezmoi following the existing `grain` OpenTUI pattern.
- **Non-Goals:**
  - Modifying `a` selection weights or routing behavior (read-only consumer of `agent-launcher/config.toml`).
  - Cost estimation / billing calculators, historical multi-day charts, or persistent SQLite databases.
  - Interactive authentication flows or credential mutation (never refresh/write OAuth tokens).
  - Adding live network or production-harness checks to automated tests or CI.
- **Anti-Goals:**
  - Noisy text chrome, decorative nested borders, or emojis (prefer minimal glyphs/icons and layout baked cleanly into the terminal background).
  - Blocking UI freezes during network/subprocess polls or crashing the terminal without restoring TTY state.
  - Leaking credentials or raw unescaped terminal control sequences into the UI or stderr.

## Approaches Considered

1. **Quota/capacity first + local token counts where available (Chosen):**
   - Queries live quota (`agy usage --json`, `codex app-server` JSON-RPC `account/rateLimits/read` with local session JSONL fallback, and Claude OAuth usage endpoint `https://api.anthropic.com/api/oauth/usage` using existing read-only credentials) alongside local token totals scanned from Claude and Codex session logs.
   - *Trade-off:* Gives real 5-hour/weekly headroom plus daily token burn across all three harnesses, at the cost of maintaining one collector per harness and handling OAuth/network failures cleanly.
2. **Quota/capacity only:**
   - Uniform metrics across harnesses, same per-harness collectors, but omits daily/session token counts that are already available locally for Claude and Codex.
3. **Local files + `agy usage` only:**
   - Avoids direct OAuth HTTP requests and `codex app-server` RPC, but cannot display Claude 5-hour/weekly remaining quota and leaves Codex quota stale whenever no recent Codex turn has run.

## Constraints

- Runtime: Bun `>=1.4.0` (matching the repository's Bun lockfile v2 policy in `tests/bun-project-dependencies.test.sh`) and pinned `@opentui/core` `0.5.12` (no React/Solid wrappers or extra runtime validation libraries).
- Packaging: chezmoi-managed app under `dot_config/tokens/`, POSIX shell wrapper at `dot_local/bin/executable_tokens` invoking `bun --no-install`, and `run_onchange_after_install-tokens-dependencies.sh.tmpl` honoring `packagePolicy.deniedPrefixes` and legacy `blocked_prefixes` for `bun` and `@opentui/core`.
- Cross-platform: MUST work on Linux and macOS (including Claude credential lookup from `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json` on Linux and macOS Keychain fallback when the file is absent).
- Security and hygiene: MUST NOT log or render credential tokens; MUST sanitize external strings (errors, model/bucket labels) against ANSI/control characters; MUST bound subprocess and HTTP requests with timeouts and kill timed-out child processes on cancellation or exit.
- Architecture and verification: Separate pure domain/state logic (`model.ts`), narrow-interface collectors (`collectors/*.ts`), OpenTUI rendering (`ui.ts`), and the composition root (`main.ts`). Unit tests MUST be fast, deterministic, and use practical fakes over mocks with no real network, subprocess, or TTY dependencies.

## Approved Design

- **CLI:** `tokens [--interval SECONDS] [--help]` (`--interval` overrides the default 60s remote quota poll interval; `--help` exits 0 without requiring a TTY or OpenTUI; non-TTY invocations fail cleanly on stderr with nonzero exit).
- **Config reactivity:** Re-reads `agent-launcher/config.toml` on startup and on refresh cycles so harness/model edits appear live; if a reload fails, retains the prior harness list and surfaces a non-fatal header warning.
- **Per-harness data collection:**
  - `agy`: runs `agy usage --json` (timeout 15s), parses `command.data.groups[].buckets[]` (`remaining_fraction`, `window`, `reset_time`), highlights the group matching configured models, and exposes all groups in the detail view.
  - `codex`: queries `codex app-server` over stdio JSON-RPC (`initialize` -> `initialized` -> `account/rateLimits/read`, timeout 10s) for live `primary` (5h) and `secondary` (7d) `usedPercent`, `resetsAt`, `planType`, and `credits`; scans `${CODEX_HOME:-$HOME/.codex}/sessions/` for local-day `last_token_usage` totals and falls back to the latest session's `rate_limits` snapshot if `app-server` fails.
  - `claude`: calls `GET https://api.anthropic.com/api/oauth/usage` (`Authorization: Bearer <token>`, `anthropic-beta: oauth-2025-04-20`, timeout 10s) using read-only OAuth credentials for `five_hour`, `seven_day`, model-specific 7d buckets, and `extra_usage`; scans `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/*/*.jsonl` (deduplicated by `message.id` / `requestId`) for local-day input, cache-read, cache-creation, and output tokens.
  - Unknown or missing-from-`PATH` configured harnesses render as rows with explicit `unsupported` or `missing` status indicators.
- **Polling cadence:** Remote quota polls every 60s by default (configurable via `--interval`); local token files refresh every 5s; reset countdowns and staleness ages re-render every 1s using the local clock without triggering I/O. In-flight polls are deduplicated per harness so overlapping timers never pile up.
- **UI layout and controls:** Minimal, icon-forward, background-baked OpenTUI view with a single-line header (status glyph, last update, key hints), per-harness rows (status glyph, harness + configured model(s), 5h and 7d bars with `%` and reset countdown, compact today's token line), and an inline detail panel for the selected harness (all buckets, per-model token breakdown, source/staleness/error). Keys: `↑/↓` or `j/k` move selection, `Enter`/`Space` toggle detail expansion, `r` triggers immediate refresh, `PgUp/PgDn` scroll on short terminals, `q`/`Ctrl+C` quit cleanly.

## Left to the Builder

- Exact glyph set and terminal color accents (keeping high readability across light and dark terminals without heavy boxes).
- Exact bar width breakpoints for narrow terminals (`<80` columns).
- Exact local file-scan optimization details (e.g., skipping session files whose `mtime` predates local midnight when computing today's totals while still finding the newest file for Codex fallback `rate_limits`).
