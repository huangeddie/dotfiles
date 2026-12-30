# tokens: Bullet-Graph TUI Redesign, Quartile Distribution, Codex Backfill, and agy Local Tokens

## Intent and Why

Redesign the `tokens` OpenTUI visual hierarchy around an A1 **bullet-graph pace rail** layout so users can read current quota burn, historical variation (`p25–p75` interquartile range and `min–max`), and reset timing in a single glance without decorative borders or ambiguous labels. Pair the redesign with an idempotent `tokens --backfill` command to populate Codex's historical quota database from existing `~/.codex/sessions/**/*.jsonl` logs, and add local daily token scanning for `agy` transcripts so all three configured harnesses display live `today` token totals.

## Goals, Non-Goals, and Anti-Goals

- **Goals:**
  - Extend `BucketPace` in `dot_config/tokens/history.ts` with historical quartiles and bounds (`historicalMin`, `historicalP25`, `historicalP75`, `historicalMax`) alongside `historicalMedian` and `historicalMean`.
  - Switch historical pace coloring (`n >= 3`) to quartile-based signals: `"under"` (emerald, `▼`, room to spend) when `used < p25`; `"on-pace"` (sky, `·`, normal variation) when `p25 <= used <= p75`; `"over"` (coral, `▲`, conserve) when `used > p75`. Keep `±5` percentage-point thresholds around linear pace during cold start (`n < 3`).
  - Redesign `dot_config/tokens/ui.ts` using `@opentui/core` `StyledText` for background-baked color and typographic hierarchy (no bordered cards, no emojis):
    - Header: `● tokens  12s ago` + right-aligned terse key hints (`r  ↑↓  ⏎  q`).
    - Harness header: status glyph, bold harness name, muted model/plan, right-aligned `today <total> (<out> out)`.
    - Quota rails (0% → 100% **used**, growing left→right): proportional bullet rail (`━━` current used, `▓▓` `p25–p75` IQR band, `◆` median remaining visible even when `used > med`, `│` linear pace during cold start), direct readout (`▼  50% / 74% med` or `▼  22% / 92% pace`), and unambiguous reset countdown (`↻ in 4h 20m`).
    - Expanded detail (`Enter`/`Space`): disambiguated multi-group quartile summary (`p25`, `med`, `p75`, `range`, `mean`, `n`), secondary bucket rails, per-model today token breakdown, credits, source, and fetch age.
    - Subtle bottom legend: `━━ used   ▓▓ p25–p75   ◆ median   │ linear pace`.
  - Add idempotent, headless `tokens --backfill` (no TTY or `@opentui/core` required) importing historical Codex `rate_limits` from `~/.codex/sessions/**/*.jsonl` into `history.sqlite`, carrying forward each *completed* window's final observed `used%` across its remaining bins (`lastBin + 1 .. 19`) to avoid late-window survivorship bias toward 100%-capped sessions while leaving in-progress windows observed-only.
  - Add `agy` local token scanning from `${AGY_DATA_DIR:-$HOME/.gemini/antigravity-cli}/brain/**/transcript.jsonl` (`source === "MODEL"`, `created_at` in local today) so `agy` reports `today` total, input, cache read, output, and per-model tokens.
- **Non-Goals:**
  - Changing SQLite schema (`quota_windows` and `quota_bin_samples` already store everything needed for quartiles and backfill).
  - Adding background daemon timers or modifying `agent-launcher` (`a`) routing.
  - Backfilling historical quota `%` for `claude` or `agy` (neither stores historical quota percentages locally).
- **Anti-Goals:**
  - Relative vs. percentage-point ambiguity in bar readouts (use direct `now / baseline` instead of bare `±X%`).
  - Ambiguous reset vs. fetch timestamps (`↻ in …` for future resets, `… ago` for past fetches) or cryptic `↑` token arrows (`(31k out)` instead).
  - Uncontrolled terminal escapes, boxed UI chrome, or emojis.

## Approaches Considered

1. **Bullet-Graph Pace Rails (A1, Chosen):**
   - Embeds `used`, `p25–p75`, and `◆` median / `│` pace directly into each 5h and 7d quota rail with `now / baseline` readout, `↻ in …` reset, and right-aligned `today <total> (<out> out)`.
   - *Trade-off:* Compact vertical footprint and single-glance variation reading, using a 1-line legend at the bottom.
2. **Split-Pane Triage + 20-Bin Trajectory Curve (B):**
   - Always shows full time-series trajectory on the right without pressing `Enter`, but requires `>= 90` columns and more vertical space.
3. **Dense Telemetry Matrix + Footer Whisper Strip (C):**
   - Fits an 8–10 row persistent strip, but compresses columns tightly and only shows distribution for one harness at a time.

## Constraints

- Zero new runtime dependencies: use existing `@opentui/core` `0.5.12` (`StyledText`, `fg`, `bg`, `bold`, `dim`) and built-in `bun:sqlite`.
- `tokens --backfill` MUST be mutually exclusive with `--record` and `--interval`, MUST run headless without TTY or `@opentui/core`, and MUST be idempotent across repeated invocations.
- Pure bullet-rail cell computation (`buildBulletRailCells`), quartile math, Codex backfill parsing/carry-forward, and `agy` transcript parsing MUST be deterministic and unit-tested with practical fakes / `:memory:` SQLite (zero real disk/network/subprocess calls in unit tests).

## Left to the Builder

- Exact hex palette tuning for terminal readability and narrow-width (`< 80` col) rail/column compression.
- Exact summary stdout line printed by `tokens --backfill` (e.g., scanned files, windows imported, bin samples upserted).
