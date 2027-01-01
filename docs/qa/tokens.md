# tokens QA Checklist

Manual, discretionary QA checks for `tokens` (`dot_local/bin/executable_tokens`
and `dot_config/tokens/`). Do not add these checks to automated hooks or CI.

## Deployment

1. Preview `chezmoi diff` and confirm only `tokens` files and the dependency
   installer hook are pending.
2. Run `chezmoi apply` (or `cza`) and verify `~/.local/bin/tokens` is executable
   and `~/.config/tokens/node_modules/@opentui/core` is installed.

## Live Collector Parity

Run `tokens` in an interactive terminal and compare each harness against its
live upstream source:

- **agy:** Run `agy usage --json` in a second pane. Confirm the primary model
  group (`Gemini Models` for `gemini-*` models in `config.toml`) renders as the
  main 5h / 7d bars, and expanding `agy` (`Enter`) reveals secondary model
  groups (`Claude and GPT models`).
- **codex:** Confirm live 5h / 7d remaining percentages and reset countdowns
  match `codex app-server` (`account/rateLimits/read`), and today's token total
  updates within ~5s after a Codex turn. Temporarily disconnect network or use a
  broken `CODEX_HOME` / mock outage and verify Codex falls back to `cached`
  using the latest `~/.codex/sessions/**/*.jsonl` `rate_limits`.
- **claude:** Confirm live 5h / 7d remaining percentages match Claude's usage
  view and today's token total updates within ~5s after a Claude turn. Verify
  expanding `claude` (`Enter`) shows model-specific 7d buckets (when returned),
  per-model today token counts, and spending against the monthly credit cap
  (when reported). Confirm no access token ever appears in any error text when
  credentials are expired or rejected.

## Interactive TUI and Live Config Reload

- Press `↑`/`↓` and `j`/`k` to move selection across harnesses; verify clamping
  at the top and bottom.
- Press `Enter` or `Space` to expand/collapse the selected harness detail block.
- Press `r` to trigger an immediate refresh and verify the header glyph pulses
  (`◌` -> `●`) without freezing keyboard input.
- Check that each harness shows its own quota age once, in dim text for live
  data and amber for stale or cached data. Expand a row and narrow the terminal.
  The age should remain visible and the dashboard title should have no timer.
- Simulate a Claude usage HTTP 429 after a successful poll. Verify the last
  quotas stay visible as stale and the pause counts down in both views.
  Timer ticks and `r` should skip Claude quota requests until `Retry-After`
  (five minutes if missing or unusable). Other harnesses and local counts
  should keep updating. Verify the next successful poll clears the warning.
- Edit `~/.config/agent-launcher/config.toml` (e.g., add an unknown harness or
  change a model) and press `r`: verify the list updates live and unknown or
  missing-from-`PATH` harnesses display `?` / `✕` statuses.
- Introduce a temporary syntax error in `config.toml` and press `r`: verify the
  prior harness list stays visible with a non-fatal `! config:` header warning,
  then restore `config.toml` and confirm the warning clears on next refresh.
- Resize the terminal below 80 columns and to a short height (<15 rows): verify
  bars narrow cleanly, `PgUp`/`PgDn` scroll, and no escape artifacts appear.
- Quit with `q` and with `Ctrl+C`: verify the terminal cursor, alternate screen,
  and shell echo restore cleanly with zero lingering `agy` or `codex app-server`
  child processes.

## Idle Harnesses

- Leave one agent working and the others finished or closed on every machine.
  Within about a minute, confirm the finished ones show a dim `○`. After the
  next poll interval, only the working one's quota age should have reset.
- Start and finish a short turn in a finished session. Confirm its quota is
  fetched at the next interval. Repeat with a session on another machine.
- Press `r` and confirm every harness is fetched, including inactive ones.
- Put a `rex` that exits 1 first on `PATH`. Confirm every dot stays `●` and
  every harness is fetched at each interval.

## Historical Recording, Backfill, and A1 Bullet-Graph UI

- Run `tokens --backfill` in a non-interactive shell (`tokens --backfill </dev/null`):
  confirm it scans `~/.codex/sessions/**/*.jsonl`, prints `codex backfill: <N> files · <W> windows · <S> bin samples`,
  populates `history.sqlite`, and is idempotent on a second run.
- Run `tokens --record` in a non-interactive shell (`tokens --record </dev/null`):
  confirm it prints one summary line per configured harness, exits 0, and
  creates `${XDG_STATE_HOME:-$HOME/.local/state}/tokens/history.sqlite` (or the
  path in `TOKENS_HISTORY_DB`).
- Inspect the A1 bullet-graph TUI (`tokens`):
  - Confirm the title has right-aligned keys (`r  ↑↓  ⏎  q`) and each harness shows its own fetch age.
  - Confirm all three harnesses (`codex`, `agy`, `claude`) display right-aligned `today <total> (<out> out)` tokens.
  - Check 5h and 7d rails with usage below, inside, and above the historical
    range. The green line should cross a continuous shaded p25–p75 band.
    Check that `│` tracks elapsed time even when `◆` shows a historical median.
    Both markers should turn green when reached. If they round to the same
    column, check for a single `◈`. With fewer than three samples only `│`
    should appear. In wide and narrow layouts, check that the percentage
    to the right of the slash matches elapsed time. With usage above linear
    pace by more than five points but below p25, expect a red ▲.
  - On a wide terminal, check that 35% used leaves a visible gap before a
    38% lower quartile. Check the reset countdown still fits at 80 columns.
  - Expand a harness (`Enter`) and confirm quartile spread (`p25`, `med`, `p75`, `range`, `mean`, `n`) and per-model today token breakdowns render cleanly.
- Point `TOKENS_HISTORY_DB` at an unwritable path (e.g., `/dev/null/bad.sqlite`)
  and launch `tokens`: confirm the TUI still opens, displays `! history:` in the
  header, and continues showing linear pace fallback.

## Cross-Machine Sync

- Run `tokens --sync` twice. Confirm it prints one line per other machine and
  that the second run leaves the window and bin counts unchanged.
- Run it with one machine asleep. Confirm the others still merge, only that
  machine is reported, and the exit status is nonzero.
- Open `tokens` and use the keys during the sync. Input should not pause. With
  a machine asleep, confirm `! sync:` names it and the dashboard keeps working.
- Quit during a sync. After two minutes, confirm that
  `rex -S HOST ls | grep tokens-sync` finds nothing on any machine.

## Cross-Platform Verification

- Verify separately on Linux (`~/.claude/.credentials.json`) and macOS (Keychain
  fallback via `security find-generic-password -s "Claude Code-credentials" -w`
  when `.credentials.json` is absent). Do not mark macOS verified from Linux.
