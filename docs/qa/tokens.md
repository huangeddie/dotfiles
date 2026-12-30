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
  per-model today token counts, and extra usage (when enabled). Confirm no
  access token ever appears in any error text when credentials are expired or
  rejected.

## Interactive TUI and Live Config Reload

- Press `↑`/`↓` and `j`/`k` to move selection across harnesses; verify clamping
  at the top and bottom.
- Press `Enter` or `Space` to expand/collapse the selected harness detail block.
- Press `r` to trigger an immediate refresh and verify the header glyph pulses
  (`◌` -> `●`) without freezing keyboard input.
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

## Historical Recording, Backfill, and A1 Bullet-Graph UI

- Run `tokens --backfill` in a non-interactive shell (`tokens --backfill </dev/null`):
  confirm it scans `~/.codex/sessions/**/*.jsonl`, prints `codex backfill: <N> files · <W> windows · <S> bin samples`,
  populates `history.sqlite`, and is idempotent on a second run.
- Run `tokens --record` in a non-interactive shell (`tokens --record </dev/null`):
  confirm it prints one summary line per configured harness, exits 0, and
  creates `${XDG_STATE_HOME:-$HOME/.local/state}/tokens/history.sqlite` (or the
  path in `TOKENS_HISTORY_DB`).
- Inspect the A1 bullet-graph TUI (`tokens`):
  - Confirm header shows fetch age (`12s ago`) and right-aligned keys (`r  ↑↓  ⏎  q`).
  - Confirm all three harnesses (`codex`, `agy`, `claude`) display right-aligned `today <total> (<out> out)` tokens.
  - Confirm 5h / 7d rails grow left→right for `used %`, overlay `▓▓` (`p25–p75`) and `◆` (median, remaining visible even when `used > med`) or `│` (linear pace when `n < 3`), color emerald (`< p25`), sky (`p25–p75`), or coral (`> p75`), show `now / baseline med|pace`, and show `↻ in …` (or `↻ now`).
  - Expand a harness (`Enter`) and confirm quartile spread (`p25`, `med`, `p75`, `range`, `mean`, `n`) and per-model today token breakdowns render cleanly.
- Point `TOKENS_HISTORY_DB` at an unwritable path (e.g., `/dev/null/bad.sqlite`)
  and launch `tokens`: confirm the TUI still opens, displays `! history:` in the
  header, and continues showing linear pace fallback.

## Cross-Platform Verification

- Verify separately on Linux (`~/.claude/.credentials.json`) and macOS (Keychain
  fallback via `security find-generic-password -s "Claude Code-credentials" -w`
  when `.credentials.json` is absent). Do not mark macOS verified from Linux.
