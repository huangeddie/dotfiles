# tokens A1 Bullet-Graph UI Redesign, Quartiles, Codex Backfill, and agy Local Tokens Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Redesign the `tokens` OpenTUI screen around the approved A1 colored bullet-graph pace rail layout, expose full historical quartile variation (`p25–p75`, `min–max`), add idempotent headless `tokens --backfill` for Codex session history, and add local daily token counts for `agy`.

**Architecture:** Extend `history.ts` with quartile statistics, quartile-based pace signals, and Codex session backfill (with completed-window carry-forward); add `agy` transcript scanning in `collectors/agy.ts` + `registry.ts`; add pure bullet-rail cell computation and A1 text formatters in `model.ts`; render background-baked truecolor hierarchy via `@opentui/core` `StyledText` in `ui.ts` and wire `--backfill` + `AGY_DATA_DIR` in `main.ts` and `executable_tokens`.

**Tech Stack:** Bun (`>=1.4.0`), `bun:sqlite`, TypeScript (strict), `@opentui/core` (`0.5.12`, `StyledText`), `bun:test`, Bash.

**Spec:** [2026-12-29-tokens-ui-redesign-and-distribution-design.md](../specs/2026-12-29-tokens-ui-redesign-and-distribution-design.md)

## Global Constraints

- Zero new runtime dependencies: use existing `@opentui/core` `0.5.12` (`StyledText`, `fg`, `bg`, `bold`, `dim`) and built-in `bun:sqlite`.
- Keep existing 3NF SQLite schema (`quota_windows` + `quota_bin_samples`) unchanged; all writes use `BEGIN IMMEDIATE`.
- No bordered boxes, no emojis, no raw ANSI escape sequences in UI strings (use `@opentui/core` `StyledText` chunks).
- `tokens --backfill` must be mutually exclusive with `--record` and `--interval`, run headless without TTY or `@opentui/core`, and be idempotent.
- All unit tests must be fast, deterministic, and use practical fakes / `:memory:` SQLite without real network, real harness subprocesses, or TTY dependencies.

## Review Focus

- **Bullet-rail overshoot & boundary alignment:** `buildBulletRailCells` must keep `◆` visible even when `used > med`, preserve `inIqr: true` behind overlapping `━` cells, and never produce out-of-bounds indices or wrong lengths at `0%`, `100%`, or `p25 = med = p75 = 100` (pinned in Task 3).
- **Completed vs. active window carry-forward during `--backfill`:** completed Codex windows (`resetAtMs <= nowMs`, `maxUsed > 0`) must carry forward their last observed `usedPercent` across remaining bins (`lastBin + 1 .. 19`), in-progress windows (`resetAtMs > nowMs`) must stay observed-only, and repeated `--backfill` runs must be idempotent (pinned in Task 1).
- **Quartile edge cases and signal switching:** `computePaceComparison` must return `null` quartiles at `n = 0`, single-value quartiles at `n = 1`, linear pace with `±5` threshold at `n < 3`, and quartile thresholds (`used < p25` -> `"under"`, `used > p75` -> `"over"`, else `"on-pace"`) at `n >= 3` (pinned in Task 1).
- **Malformed/non-MODEL `agy` transcript lines and missing `brain/` dir:** `parseAgyTranscriptLines` must ignore non-MODEL events, yesterday's timestamps, and truncated JSONL lines; `collectAgyLocal` must return `null` cleanly if no transcripts exist (pinned in Task 2).
- **Headless `--backfill` without `@opentui/core`, flag conflicts, and `"↻ now"` vs `"↻ in …"`:** `executable_tokens` must pass `--backfill` before checking `node_modules/@opentui/core`, `parseArgs` must reject `--backfill` with `--record` or `--interval`, and `ui.ts` must render `"↻ now"` (not `"↻ in now"`) when elapsed and `"↻ —"` when null (pinned in Tasks 3 and 4).

---

### Task 1: Quartiles, Quartile-Based Signals, and Codex Historical Backfill (`history.ts`)

**Files:**
- Modify: `dot_config/tokens/history.ts`
- Modify: `tests/tokens-history.test.ts`

**Interfaces:**
- Consumes: `parseCodexRateLimits` from `./collectors/codex`, `FileSystem` from `./collectors/types`
- Produces in `dot_config/tokens/history.ts`:
  - Extended `BucketPace`: adds `historicalMin: number | null`, `historicalP25: number | null`, `historicalP75: number | null`, `historicalMax: number | null`
  - `BackfillWindowRecord`: `{ harness: string; bucketId: string; windowKind: string; durationMs: number; resetAtMs: number; bins: ReadonlyMap<number, { usedPercent: number; sampledAtMs: number }> }`
  - `BackfillSummary`: `{ scannedFiles: number; windowsRecorded: number; samplesRecorded: number }`
  - Extended `HistoryStore`: adds `recordWindowBins(record: BackfillWindowRecord): number` (returns number of bin samples upserted)
  - `backfillCodexSessions(deps: { fs: FileSystem; codexHome: string; store: HistoryStore; nowMs: number; harnessName?: string }): Promise<BackfillSummary>`

- [ ] **Step 1: Add failing tests in `tests/tokens-history.test.ts`**

Add tests asserting:
- `computePaceComparison_computes_quartiles_and_uses_p25_p75_signals_at_3_plus_samples`:
  - `n = 0`: `historicalMin/P25/Median/P75/Max/Mean` all `null`, linear pace `±5` threshold.
  - `n = 1` (`[60]`): `historicalMin = 60, historicalP25 = 60, historicalMedian = 60, historicalP75 = 60, historicalMax = 60`, still `baselineKind: "pace"`.
  - `n = 9` (`[6, 30, 57, 65, 74, 88, 100, 100, 100]`): `historicalMin = 6, historicalP25 = 57, historicalMedian = 74, historicalP75 = 100, historicalMax = 100`; at `used = 50` (`< 57`) -> `"under"`; at `used = 60` (`57..100`) -> `"on-pace"`.
  - `n = 4` (`[40, 50, 60, 70]` -> `p25 = 48, med = 55, p75 = 63`): at `used = 74` (`> 63`) -> `"over"`; at `used = 55` -> `"on-pace"`; at `used = 45` (`< 48`) -> `"under"`.
- `backfillCodexSessions_imports_completed_windows_with_carry_forward_keeps_active_observed_only_and_is_idempotent`:
  - Fake `FileSystem` with 2 session JSONLs containing 3 completed 5h windows (one stopping at bin 4 with `46%` used, two others hitting `80%` and `100%`) plus 1 active window (`resetAtMs > nowMs`) at bin 2 (`30%` used), plus 1 idle `0%` window.
  - First `backfillCodexSessions` call: completed window stopping at bin 4 carries forward `46%` into bins `5..19` (verified by querying `computePaces` at bin 10 -> sees `46`, `80`, `100` -> `sampleCount: 3`, `historicalMedian: 80` instead of dropping the `46%` window); active window is recorded ONLY at bin 2 (not bin 10); idle `0%` window is skipped.
  - Second `backfillCodexSessions` call on the same `:memory:` store produces identical `sampleCount: 3` and identical `historicalMedian: 80` (idempotent).

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/tokens-history.test.ts`
Expected: FAIL because `backfillCodexSessions` and quartile fields do not exist yet.

- [ ] **Step 3: Implement quartile math, quartile signals, `recordWindowBins`, and `backfillCodexSessions` in `dot_config/tokens/history.ts`**

- Linear-interpolated percentile helper `percentileRounded(sorted: readonly number[], p: number): number`: `idx = (sorted.length - 1) * p; lo = Math.floor(idx); hi = Math.ceil(idx); Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo))`.
- In `computePaceComparison`: when `useHistorical` (`sampleCount >= MIN_HISTORICAL_SAMPLES`), set `signal` to `"under"` if `currentUsedPercent < historicalP25!`, `"over"` if `currentUsedPercent > historicalP75!`, else `"on-pace"`.
- In `createSqliteHistoryStore`: add `recordWindowBins(record)` using `BEGIN IMMEDIATE` (skip if `maxUsed <= 0`, cluster `resetAtMs` within `clusterToleranceMs(durationMs)`, upsert each `(progress_bin, used_percent, sampled_at_ms)`).
- In `backfillCodexSessions`: walk `join(codexHome, "sessions")` `.jsonl` files, parse `event_msg` `token_count` `rate_limits` via `parseCodexRateLimits`, group by `(bucket.id, clustered resetAtMs)` tracking each bin's latest `(sampledAtMs, usedPercent)`. For completed windows (`resetAtMs <= nowMs`), find the highest observed bin `lastBin` and carry forward its `usedPercent` to bins `lastBin + 1 .. 19` (with `sampledAtMs = resetAtMs`). For active windows (`resetAtMs > nowMs`), record only observed bins.

- [ ] **Step 4: Run tests and typecheck**

Run: `bun test tests/tokens-history.test.ts && bun run --cwd dot_config/tokens typecheck`
Expected: PASS and `tsc --noEmit` exits 0.

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/history.ts tests/tokens-history.test.ts
git commit -m "feat(tokens): add historical quartiles, quartile signals, and Codex backfill"
```

---

### Task 2: `agy` Local Token Scanning (`collectors/agy.ts`, `collectors/registry.ts`)

**Files:**
- Modify: `dot_config/tokens/collectors/agy.ts`
- Modify: `dot_config/tokens/collectors/registry.ts`
- Modify: `tests/tokens-collectors.test.ts`

**Interfaces:**
- Consumes: `DayBounds`, `FileSystem` from `./types`; `LocalTokenUsage`, `ModelTokenCount`, `sanitizeTerminalText` from `../model`
- Produces in `dot_config/tokens/collectors/agy.ts`:
  - `parseAgyTranscriptLines(lines: Iterable<string>, dayStartMs: number, dayEndMs: number): LocalTokenUsage`
  - `collectAgyLocal(deps: { fs: FileSystem; agyDataDir: string; now: () => number; dayBounds: (nowMs: number) => DayBounds }): Promise<LocalTokenUsage | null>`
  - Extended `collectAgy`: accepts optional `fs`, `agyDataDir`, `dayBounds` and attaches `localTokens` in parallel with `agy usage --json`
- Produces in `dot_config/tokens/collectors/registry.ts`:
  - Extended `CollectorContext`: adds `agyDataDir?: string`
  - `collectLocalTokens`: handles `case "agy"` when `ctx.agyDataDir` is set

- [ ] **Step 1: Add failing tests in `tests/tokens-collectors.test.ts`**

Add tests asserting:
- `parseAgyTranscriptLines_sums_today_model_steps_by_model_and_skips_non_model_and_corrupt_lines`:
  - Given `USER_INPUT`, `SYSTEM_MESSAGE`, yesterday's `MODEL`, two today `MODEL` steps across `gemini-4-neon-high` and `gemini-helium-tiered-xhigh` (`input_tokens`, `cache_read_tokens`, `output_tokens`), and a truncated JSON line -> sums only today's `MODEL` steps into `today` (`cacheWriteTokens: 0`, `totalTokens = input + cache_read + output`) and sorted `byModel`.
- `collectAgy_and_collectAgyLocal_attach_today_tokens_from_brain_transcripts`:
  - Fake `FileSystem` with `/home/test/.gemini/antigravity-cli/brain/conv-1/.system_generated/logs/transcript.jsonl` (today `mtimeMs`) and an unrelated file `notes.jsonl` (ignored because filename !== `transcript.jsonl`).
  - `collectAgy` attaches `localTokens` alongside `agy usage --json` buckets; `collectAgyLocal` returns `null` when no transcripts exist.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/tokens-collectors.test.ts`
Expected: FAIL because `parseAgyTranscriptLines` and `collectAgyLocal` do not exist yet.

- [ ] **Step 3: Implement `parseAgyTranscriptLines`, `collectAgyLocal`, and wire into `collectAgy` and `registry.ts`**

- Scan `join(agyDataDir, "brain")` via `fs.listFiles(brainDir, "transcript.jsonl")`, filter `mtimeMs >= startMs`, parse `source === "MODEL"` records whose `created_at` falls in `[startMs, endMs)`.
- In `collectAgy`: when `deps.fs && deps.agyDataDir && deps.dayBounds` are provided, run `collectAgyLocal` in parallel with `agy usage --json` and attach `localTokens` on both success and error snapshots.
- In `registry.ts`: pass `fs`, `agyDataDir`, `dayBounds` to `collectAgy`, and add `case "agy"` in `collectLocalTokens`.

- [ ] **Step 4: Run tests and typecheck**

Run: `bun test tests/tokens-collectors.test.ts && bun run --cwd dot_config/tokens typecheck`
Expected: PASS and `tsc --noEmit` exits 0.

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/collectors/agy.ts dot_config/tokens/collectors/registry.ts tests/tokens-collectors.test.ts
git commit -m "feat(tokens): add local daily token scanning for agy transcripts"
```

---

### Task 3: Bullet-Graph Rail Geometry, A1 Formatters, and `--backfill` Flag (`model.ts`)

**Files:**
- Modify: `dot_config/tokens/model.ts`
- Modify: `tests/tokens-model.test.ts`

**Interfaces:**
- Consumes: `BucketPace` from `./history`
- Produces in `dot_config/tokens/model.ts`:
  - Extended `ParsedArgs`: `{ help: boolean; record: boolean; backfill: boolean; intervalSeconds: number }`
  - `BulletCellKind`: `"used" | "iqr" | "median" | "pace" | "empty"`
  - `BulletRailCell`: `{ char: "━" | "▓" | "◆" | "│" | "─"; kind: BulletCellKind; inIqr: boolean }`
  - `buildBulletRailCells(usedPercent: number, pace: BucketPace | undefined, width: number): BulletRailCell[]`
  - Updated `formatAge`: `"just now"`, `"42s ago"`, `"3m ago"`, `"2h ago"`, `"—"`
  - Updated `formatPaceCompact(pace: BucketPace, narrow: boolean): string`:
    - Wide: `▼  50% / 74% med` (padded 3-char `used%`), `▲  74% / 60% med`, `·  26% / 28% med`, `▼  22% / 92% pace`
    - Narrow: `▼ 50/74m`, `▲ 74/60m`, `· 26/28m`, `▼ 22/92p`
  - Updated `formatPaceDetail(bucketLabel: string, pace: BucketPace): string`:
    - Historical (`baselineKind === "median"`): `5h  12% elapsed · p25 57 · med 74 · p75 100 · range 6–100 · mean 71 (n=9)`
    - Cold start (`baselineKind === "pace"`): `5h  92% elapsed · 22% used · pace 92% (n=1/3)`

- [ ] **Step 1: Update & add failing tests in `tests/tokens-model.test.ts`**

Update existing `parseArgs`, `formatAge`, `formatPaceCompact`, and `formatPaceDetail` tests to the new A1 contracts, and add:
- `parseArgs_supports_backfill_and_rejects_conflicts_with_record_or_interval`:
  - `parseArgs(["--backfill"])` -> `{ help: false, record: false, backfill: true, intervalSeconds: 60 }`.
  - Rejects `["--backfill", "--record"]`, `["--backfill", "--interval", "30"]`.
- `buildBulletRailCells_aligns_used_iqr_median_and_pace_markers_and_handles_overshoot`:
  - Codex 7d (`used=9`, `p25=18`, `med=27`, `p75=38`, `width=25`): length 25, `used` fills cells `0..1`, `iqr` cells cover `p25..p75`, `◆` sits at `Math.round(0.27 * 24) = 6`.
  - Claude 5h overshoot (`used=74`, `p25=48`, `med=60`, `p75=70`, `width=25`): `◆` stays visible at `Math.round(0.60 * 24) = 14` with `inIqr: true`, `used` extends past `◆` to cell 17 with `inIqr: true` inside `p25..p75`.
  - Cold start (`used=22`, `baselineKind="pace"`, `baselinePercent=92`, `width=25`): `│` sits at `Math.round(0.92 * 24) = 22`, zero `iqr` cells.
  - Edge cases: `width = 0` -> `[]`; `used = 0`, `used = 100`, `p25 = med = p75 = 100` never throw or exceed `width`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/tokens-model.test.ts`
Expected: FAIL because `backfill`, `buildBulletRailCells`, and updated A1 formatters do not match yet.

- [ ] **Step 3: Implement updates in `dot_config/tokens/model.ts`**

Implement `--backfill` parsing + conflict validation, `"… ago"` in `formatAge`, A1 `formatPaceCompact` and `formatPaceDetail`, and `buildBulletRailCells`.

- [ ] **Step 4: Run tests and typecheck**

Update the existing `formatHarnessLines` string assertions in `tests/tokens-model.test.ts` that directly embed `formatAge`, `formatPaceCompact`, and `formatPaceDetail` outputs so Task 3's suite is completely green on its own commit, then run:
`bun test tests/tokens-model.test.ts tests/tokens-history.test.ts && bun run --cwd dot_config/tokens typecheck`
Expected: all tests PASS and `tsc --noEmit` exits 0.

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/model.ts tests/tokens-model.test.ts
git commit -m "feat(tokens): add bullet-rail cell geometry, A1 formatters, and --backfill arg"
```

---

### Task 4: Styled OpenTUI A1 Redesign, `--backfill` Wiring, Launcher, CLI Tests, and QA Doc

**Files:**
- Modify: `dot_config/tokens/ui.ts`
- Modify: `dot_config/tokens/main.ts`
- Modify: `dot_local/bin/executable_tokens`
- Modify: `tests/tokens-model.test.ts`
- Modify: `tests/tokens-cli.test.sh`
- Modify: `docs/qa/tokens.md`

**Interfaces:**
- Consumes: `buildBulletRailCells`, `formatPaceCompact`, `formatPaceDetail`, `formatAge`, `formatCountdown` from `./model`; `backfillCodexSessions` from `./history`; `StyledText`, `TextChunk`, `fg`, `bg`, `bold` from `@opentui/core`
- Produces:
  - Background-baked styled OpenTUI rendering (`StyledText`) + plain-text `formatHarnessLines` projection in `dot_config/tokens/ui.ts`
  - Headless `--backfill` execution and `AGY_DATA_DIR` wiring in `dot_config/tokens/main.ts` and `dot_local/bin/executable_tokens`

- [ ] **Step 1: Add failing UI and CLI tests in `tests/tokens-model.test.ts` and `tests/tokens-cli.test.sh`**

In `tests/tokens-model.test.ts`:
- Update `formatHarnessLines` assertions to check A1 layout:
  - Harness header includes `today 50k (3k out)`.
  - Bucket row uses bullet-rail glyphs (`━`/`▓`/`◆`/`│`), A1 readout (`▼  50% / 70% med`), and unambiguous reset (`↻ in …`, or `↻ now` when elapsed, `↻ —` when null).
  - Expanded detail includes `p25`, `med`, `p75`, `range`, `mean`, `n`, and disambiguates multi-group labels (`Gemini Models 5h`, `Claude and GPT models 5h`).
- Add test `formatHarnessLines_renders_reset_now_and_dash_without_in_prefix` verifying elapsed reset renders `↻ now` (not `↻ in now`) and null reset renders `↻ —` (not `↻ in —`).

In `tests/tokens-cli.test.sh`:
- `--help` mentions `--backfill` and `AGY_DATA_DIR`.
- `--backfill --record` and `--backfill --interval 10` exit nonzero.
- Headless `--backfill </dev/null` runs without TTY and without `node_modules/@opentui/core` against a temp `CODEX_HOME` containing a completed session JSONL, creates `TOKENS_HISTORY_DB`, prints summary, and is idempotent on a second run.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/tokens-model.test.ts; bash tests/tokens-cli.test.sh`
Expected: FAIL because `ui.ts`, `main.ts`, and `executable_tokens` are not updated yet.

- [ ] **Step 3: Implement A1 styled `ui.ts`, wire `--backfill` and `AGY_DATA_DIR` in `main.ts` and `executable_tokens`, and update `docs/qa/tokens.md`**

- In `dot_config/tokens/ui.ts`:
  - Render using `@opentui/core` `StyledText` (`TextChunk[]` via `fg`/`bg`/`bold`):
    - Palette: emerald `#34d399` (`under`/live), sky `#7dd3fc` (`on-pace`/selected marker), coral `#fb7185` (`over`/error), amber `#fbbf24` (`cached`/`stale`), bright `#f8fafc` (`◆`/`│`/names/values), mid `#8c96aa` (models/today), dim `#5b6476` (metadata/reset/legend), iqr fg `#475569`, iqr overlap bg `#242c3d`, track `#2a3140`, selected row bg `#1a1f2b`.
    - Header line: `● tokens  12s ago` left + `r  ↑↓  ⏎  q` right-aligned; `! config:` / `! history:` underneath in coral/amber when set.
    - Harness header: `▸ ● codex   gpt-6.3-astra high · plus` left + `today 17.1M (31k out)` right-aligned when `width >= 72` (or compact inline on narrow).
    - Bucket line: `    5h  <bullet rail>  <pace readout>   <↻ in … | ↻ now | ↻ —>` (for buckets with no `pace`, shows `used%` cleanly without crashing).
    - Expanded detail: disambiguated quartile lines (`formatPaceDetail`), secondary bucket rails, per-model today breakdown, credits, `src … · updated …`, full error.
    - Footer legend (dim): `  ━━ used   ▓▓ p25–p75   ◆ median   │ linear pace`.
  - Keep `formatHarnessLines(...)` returning the exact plain-text lines (derived from the same chunk builder by joining each line's chunk `.text`!) so unit tests directly cover the exact rendered text with zero duplication!
- In `dot_config/tokens/main.ts`:
  - Update `HELP` with `--backfill` and `AGY_DATA_DIR`.
  - Pass `agyDataDir = process.env.AGY_DATA_DIR?.trim() || join(home, ".gemini", "antigravity-cli")` into `CollectorContext`.
  - Handle `options.backfill` headlessly (no TTY, no OpenTUI import): open `createSqliteHistoryStore(historyDbPath)`, run `backfillCodexSessions({ fs, codexHome, store, nowMs: Date.now() })`, print sanitized summary (`codex backfill: <N> files · <W> windows · <S> bin samples`), close store, exit `0`.
- In `dot_local/bin/executable_tokens`: add `|| [ "$arg" = '--backfill' ]` to the headless bypass check.
- Update `docs/qa/tokens.md` with manual QA checks for `tokens --backfill`, `agy` local token counts, and the A1 bullet-graph colors/legend/overshoot rendering.

- [ ] **Step 4: Run all verification suites**

Run:
```bash
bash tests/tokens-cli.test.sh && bash tests/bun-project-dependencies.test.sh && bun test tests/tokens-*.test.ts && bun run --cwd dot_config/tokens typecheck && bun test tests/*.test.ts
```
Expected: all tokens tests, CLI tests, dependency tests, typecheck, and all 320+ TypeScript tests PASS.

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/ui.ts dot_config/tokens/main.ts dot_local/bin/executable_tokens tests/tokens-model.test.ts tests/tokens-cli.test.sh docs/qa/tokens.md
git commit -m "feat(tokens): redesign OpenTUI with A1 bullet-graph rails and wire --backfill"
```
