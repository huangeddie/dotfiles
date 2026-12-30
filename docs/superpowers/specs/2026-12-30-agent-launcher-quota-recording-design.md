# agent-launcher: opportunistic quota recording for tokens

## Intent and why

The `tokens` dashboard depends on `~/.config/agent-launcher/config.toml` to know
which harnesses exist, and builds historical pace baselines from live quota
observations stored in `history.sqlite`. When the dashboard is closed, those
observations stop accumulating unless someone runs `tokens --record` manually or
maintains a background timer. Triggering a throttled, single-harness quota check
when the `a` agent launcher starts an agent keeps quota history accumulating
during normal use without polling unused harnesses or running a daemon.

## Goals, non-goals, and anti-goals

- **Goals:**
  - Extend `tokens --record` with optional `--harness <name>` and
    `--if-older-than <seconds>` flags so it can check a single configured
    harness only when stale.
  - Share per-harness last-checked and rate-limit backoff timestamps in
    `history.sqlite` across both the `tokens` dashboard and headless `--record`
    runs, including 0%-used, error, and HTTP 429 responses.
  - Trigger `tokens --record --harness <name> --if-older-than 900` (15 minutes)
    silently in the background whenever `a` launches a harness (interactive or
    one-shot).
- **Non-goals:**
  - Checking quota again when an agent session exits (launch-time only for now).
  - Syncing check timestamps across Rex machines (`--export`/`--sync` stay
    unchanged).
  - Changing `a`'s harness selection, model weighting, or `--dry-run`/`--list`
    output.
- **Anti-goals:**
  - Delaying agent startup, hanging command substitution (`$(a ...)`), printing
    to stdout/stderr, or failing `a` when `tokens` is missing, slow, or broken.
  - Double-polling when the dashboard is open, when a harness is at 0% usage,
    when rate-limited, or when multiple `a` launches start concurrently.

## Constraints

- Zero new runtime dependencies; keep `tokens --record` headless (no TTY and no
  `@opentui/core`).
- 3NF SQLite table (`quota_checks`) in `history.sqlite` using `BEGIN IMMEDIATE`
  transactions so concurrent launches coordinate atomically under WAL mode and
  `busy_timeout = 3000`.
- Default launcher freshness threshold is 900 seconds (15 minutes), matching the
  15-minute width of each 5-hour quota history bin (20 bins per 5h window).
- Works identically on Linux and macOS under both bash and zsh.

## Approaches

1. **Extend `tokens --record` + detached spawn from `a`'s selector (chosen).**
   Reuses `tokens`'s existing collectors, SQLite store, and headless CLI entry
   point; `select.ts` already knows the logical harness name and runs only on
   real launches, and `child_process.spawn(..., { detached: true, stdio: "ignore" })`
   avoids bash/zsh job-control quirks and extra temp files.
2. **Spawn `tokens` directly from the `a()` shell function in `.bash_aliases`.**
   Requires passing the logical harness name back out of `select.ts` alongside
   argv and dealing with bash/zsh background job/SIGHUP differences across
   Linux and macOS.
3. **Add a systemd timer / LaunchAgent running `tokens --record`.**
   Polls periodically even when idle and adds cross-platform service management.

## Design

- **CLI (`tokens`):**
  - `tokens --record [--harness NAME] [--if-older-than SECONDS]`
  - `--harness` restricts `--record` to one configured harness name (rejecting
    unknown names). `--if-older-than` accepts a positive integer number of
    seconds. Both require `--record` and reject `--help`-excluded mode conflicts.
  - Plain `tokens --record` without `--if-older-than` keeps polling all
    configured harnesses immediately.
- **Check freshness (`quota_checks` in `history.sqlite`):**
  - Columns: `harness TEXT PRIMARY KEY`, `checked_at_ms INTEGER NOT NULL`,
    `retry_at_ms INTEGER`.
  - Before polling a harness under `--if-older-than`, atomically check and stamp
    via `BEGIN IMMEDIATE`: skip if `checked_at_ms + minAgeMs > nowMs` or
    `retry_at_ms > nowMs`; otherwise set `checked_at_ms = nowMs, retry_at_ms = NULL`
    and proceed. Skipped harnesses print `<harness>\tskipped\tchecked recently`
    and do not fail the exit code.
  - After every poll (headless `--record` and dashboard `refreshQuotas`),
    record `checked_at_ms` and `retry_at_ms` (when rate-limited) for supported,
    installed harnesses—including 0%-used and failed checks—without regressing
    newer timestamps. Dashboard check-write errors surface as non-fatal history
    warnings.
- **Launcher trigger (`agent-launcher`):**
  - On `mode === "launch"` in `dot_config/agent-launcher/select.ts`, if
    `tokens` is on `PATH`, spawn
    `tokens --record --harness <selection.harness.name> --if-older-than 900`
    detached with `stdio: "ignore"`, an ignored `error` listener, and
    `child.unref()`. Never runs on `--dry-run`, `--list`, `--help`, or errors.

## Left to the builder

- Exact internal helper names and SQL statement layout in `history.ts`.
