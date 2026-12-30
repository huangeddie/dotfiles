# tokens: historical quota recording and pace comparison

## Intent and Why

Extend the `tokens` dashboard ([2026-12-29-tokens-dashboard-design.md](./2026-12-29-tokens-dashboard-design.md)) to record live quota snapshots over time and compare current usage at the current elapsed point of each quota window (5h and 7d) against historical usage at that same point. This tells the user at a glance whether they are running behind historical pace (room to spend more generously) or ahead of pace (time to be more conservative).

## Goals, Non-Goals, and Anti-Goals

- **Goals:**
  - Persist live quota observations per window episode and 5%-wide elapsed-progress bin (`0..19`) in a local 3NF SQLite database using Bun's built-in `bun:sqlite` at `${XDG_STATE_HOME:-$HOME/.local/state}/tokens/history.sqlite` (overridable via `TOKENS_HISTORY_DB`).
  - Record automatically on every live poll while the `tokens` TUI is open, and provide a headless, non-TTY one-shot `tokens --record` CLI mode for manual or future scheduled sampling.
  - Deduplicate rolling/jittered `resetAt` timestamps into a single window episode (`±5m` tolerance for windows `<= 24h`, `±1h` for windows `> 24h`), keep at most one sample per `(window, progress_bin)`, exclude `0%`-used idle windows from both creation and baselines, and exclude the current active window from its own baseline.
  - Compare current `used%` against the **median** `used%` of prior active windows at the same progress bin once `>= 3` prior windows exist for that bin; during cold start (`< 3` prior windows), compare against linear pace (`used%` vs `elapsed%`) so the indicator works from day one.
  - Display a compact pace indicator on each quota bar (`▼ -20% med`, `▲ +15% med`, `· ~0% med`, or `pace` during cold start) and full elapsed `%`, current `used%`, historical median, historical mean, and sample count (`n`) in the expanded harness detail view.
- **Non-Goals:**
  - Installing background systemd timers or macOS LaunchAgents via chezmoi (deferred unless explicitly requested).
  - Historical backfill from Codex session files or multi-day sparklines/charts.
  - Altering `agent-launcher` (`a`) routing or weighting.
- **Anti-Goals:**
  - Polluting history with stale, cached, or error snapshots, or letting high poll frequency bias historical averages.
  - Blocking or crashing the TUI if the SQLite database is temporarily unreadable or unwritable (surface a non-fatal header warning and keep the dashboard running with linear pace fallback).
  - Adding external database dependencies or emojis.

## Approaches Considered

1. **Dashboard recording + one-shot `tokens --record` in `bun:sqlite` (Chosen):**
   - Records every live poll while `tokens` is open, exposes `tokens --record` for headless one-shot recording, and stores normalized window + bin rows in `bun:sqlite` (zero new dependencies).
   - *Trade-off:* No background daemon overhead or cross-platform service management, at the cost of gaps when `tokens` is closed unless the user later schedules `tokens --record`.
2. **Automatic background recorder (systemd user timer + macOS LaunchAgent):**
   - Captures dense curves continuously even when the TUI is closed, but adds cross-platform background services and unattended periodic network/CLI polling to chezmoi.

## Constraints

- Zero new runtime dependencies: use Bun's built-in `bun:sqlite` with `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL`, and `PRAGMA busy_timeout = 3000`.
- 3NF schema: `quota_windows` (window metadata, `max_used_percent`, `last_seen_ms`) and `quota_bin_samples` (PK `(window_id, progress_bin)`, FK to `quota_windows`).
- `tokens --record` MUST work without a TTY and without loading `@opentui/core` (and MUST reject conflicting `--interval`).
- Pure comparison math and window-binning logic MUST be decoupled from SQLite/filesystem boundaries; unit tests MUST run deterministically using in-memory SQLite (`:memory:`) or fakes with zero disk/network/subprocess dependencies.

## Approved Design

- **CLI:** `tokens [--interval SECONDS] [--record] [--help]`. `--record` runs one poll across all configured harnesses, records live quota buckets to `history.sqlite`, prints a compact sanitized summary line per harness, and exits `0` (or `1` if every available supported harness fails).
- **Window progress & clustering:** Derive window duration from `QuotaBucket.window` (`5h` -> 5h, `weekly` -> 7d, `<N>h`/`<N>d`/`<N>m`). Compute `elapsedFraction = clamp(1 - (resetAtMs - nowMs) / durationMs, 0, 1)` (returning `null` when `resetAtMs` is null/invalid, already elapsed, or exceeds `durationMs + 60s`), `progressBin = min(19, floor(elapsedFraction * 20))`, and `usedPercent = 100 - remainingPercent`. Cluster `resetAtMs` within `±5m` (`<=24h` windows) or `±1h` (`>24h` windows). Skip creating a new window row when `usedPercent === 0` (preventing rolling idle-window bloat) while still updating an existing active window if matched.
- **Comparison & signals:**
  - Query prior windows matching `(harness, bucket_id)`, `max_used_percent > 0`, and `ABS(reset_at_ms - currentResetAtMs) > toleranceMs` that have a sample at `progressBin`.
  - When `sampleCount >= 3`: baseline is historical `median` (`baselineKind: "median"`). When `< 3`: baseline is `elapsedPercent` (`baselineKind: "pace"`).
  - `deltaPercent = currentUsedPercent - baselinePercent`. Signal is `"under"` (`▼`, room to spend) when `deltaPercent < -5`, `"over"` (`▲`, be conservative) when `deltaPercent > 5`, and `"on-pace"` (`·`) within `±5%`.
- **UI integration:** Append compact pace text to each quota bar (`▼ -20% med`, `▲ +15% med`, `· ~0% med`, or `pace` when `< 3` samples; shortened on `< 80` columns). In the expanded detail view, show `elapsed%`, `used%`, historical `med`, historical `mean`, and `n` per bucket. Recompute pace on `refreshResult` and whenever a bucket's `progressBin` changes.

## Left to the Builder

- Exact compact narrow-terminal formatting (`< 80` columns) so progress bar, `%`, reset countdown, and pace indicator fit cleanly.
- Exact summary output lines for `tokens --record`.
