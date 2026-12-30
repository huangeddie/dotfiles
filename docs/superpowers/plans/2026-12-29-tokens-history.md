# tokens Historical Recording and Pace Comparison Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist live quota observations in local SQLite (`bun:sqlite`) and show per-bucket pace vs. historical median (with linear pace fallback during cold start) in the `tokens` OpenTUI dashboard plus a headless `tokens --record` mode.

**Architecture:** Isolate window-progress binning, pace comparison math, and the 3NF `bun:sqlite` store in `dot_config/tokens/history.ts`; extend `dot_config/tokens/model.ts` and `dot_config/tokens/ui.ts` with pure `BucketPace` state and compact/expanded pace rendering; wire non-fatal SQLite persistence and headless `--record` execution in `dot_config/tokens/main.ts` and `dot_local/bin/executable_tokens`.

**Tech Stack:** Bun (`>=1.4.0`), `bun:sqlite` (built-in), TypeScript (strict), `@opentui/core` (`0.5.12`), `bun:test`, Bash.

**Spec:** [2026-12-29-tokens-history-design.md](../specs/2026-12-29-tokens-history-design.md)

## Global Constraints

- Zero new runtime dependencies: use Bun's built-in `bun:sqlite` with `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL`, and `PRAGMA busy_timeout = 3000`.
- 3NF schema: `quota_windows` (`id`, `harness`, `bucket_id`, `window_kind`, `duration_ms`, `window_start_ms`, `reset_at_ms`, `max_used_percent`, `last_seen_ms`) and `quota_bin_samples` (`window_id`, `progress_bin`, `used_percent`, `sampled_at_ms`, PK `(window_id, progress_bin)`, FK to `quota_windows`).
- DB path: `TOKENS_HISTORY_DB` override, else `${XDG_STATE_HOME:-$HOME/.local/state}/tokens/history.sqlite`.
- Recording hygiene: only persist `status === "live" && source === "live"` snapshots; never create a new window row for `usedPercent === 0`; cluster `resetAt` within `±5m` (`<=24h`) or `±1h` (`>24h`); exclude `max_used_percent = 0` and the current active window from baselines.
- Comparison rules: 20 progress bins of 5% (`0..19`); switch from linear pace (`baselineKind: "pace"`) to historical median (`baselineKind: "median"`) at `MIN_HISTORICAL_SAMPLES = 3`; neutral threshold `±5%` (`delta < -5` -> `"under"` / `▼`, `delta > 5` -> `"over"` / `▲`, else `"on-pace"` / `·`).
- `tokens --record` must work without a TTY and without `@opentui/core`, and reject `--interval`.
- No emojis; no real network, real harness subprocesses, or disk fixtures in unit tests (`:memory:` SQLite and fakes only).

## Review Focus

- **Rolling idle `0%`-used windows polluting baselines:** `recordLiveSnapshot` must skip creating new window rows when `usedPercent === 0`, and baseline queries must filter `max_used_percent > 0` (pinned in Task 1).
- **`resetAt` timestamp jitter creating duplicate episodes or self-contamination:** clustering within `±5m` (`<=24h`) / `±1h` (`>24h`) must reuse one window row without drifting `reset_at_ms`, keep one sample per `(window, bin)`, and exclude the current window from its own baseline (pinned in Task 1).
- **Out-of-window, expired, or clock-skewed `resetAt` timestamps:** `computeWindowProgress` must return `null` for expired (`remainingMs < 0`) or anomalous (`remainingMs > durationMs + 60_000`) windows while clamping minor clock skew (`<= 60_000` ms) to bin `0` (pinned in Task 1).
- **Unwritable/corrupt SQLite DB breaking the TUI or getting masked by config reloads:** SQLite errors must surface via a dedicated `historyWarning` field (preserved across `configReload`) while the dashboard continues showing linear pace fallback (pinned in Task 2 and Task 3).
- **Headless `tokens --record` failing without TTY or `@opentui/core`, or accepting `--interval`:** `executable_tokens` must pass `--record` through before checking `node_modules/@opentui/core`, `parseArgs` must reject `--record` + `--interval`, and `--record` must run cleanly with `</dev/null` (pinned in Task 2 and Task 3).

---

### Task 1: History Storage, Window Binning, and Pace Comparison (`history.ts`)

**Files:**
- Create: `dot_config/tokens/history.ts`
- Test: `tests/tokens-history.test.ts`

**Interfaces:**
- Consumes: `HarnessSnapshot`, `QuotaBucket` from `./model`
- Produces in `dot_config/tokens/history.ts`:
  - Constants: `MIN_HISTORICAL_SAMPLES = 3`, `NEUTRAL_DELTA_THRESHOLD = 5`
  - Types:
    - `PaceSignal`: `"under" | "on-pace" | "over"`
    - `PaceBaselineKind`: `"median" | "pace"`
    - `WindowProgress`: `{ durationMs: number; windowStartMs: number; resetAtMs: number; elapsedFraction: number; elapsedPercent: number; progressBin: number }`
    - `BucketPace`: `{ elapsedPercent: number; progressBin: number; currentUsedPercent: number; baselineKind: PaceBaselineKind; baselinePercent: number; deltaPercent: number; signal: PaceSignal; sampleCount: number; historicalMedian: number | null; historicalMean: number | null }`
    - `HistoryStore`: `{ recordLiveSnapshot(snapshot: HarnessSnapshot, nowMs: number): void; getHistoricalBinUsedPercents(harness: string, bucket: QuotaBucket, progress: WindowProgress): number[]; computePaces(harness: string, buckets: readonly QuotaBucket[], nowMs: number): Record<string, BucketPace>; close(): void }`
  - Functions:
    - `parseWindowDurationMs(window: string): number | null`
    - `clusterToleranceMs(durationMs: number): number`
    - `computeWindowProgress(bucket: QuotaBucket, nowMs: number): WindowProgress | null`
    - `computePaceComparison(bucket: QuotaBucket, nowMs: number, historicalUsedPercents: readonly number[]): BucketPace | null`
    - `resolveHistoryDbPath(env: Record<string, string | undefined>, homeDir: string): string`
    - `createSqliteHistoryStore(dbPath: string): HistoryStore`

- [ ] **Step 1: Write failing unit tests in `tests/tokens-history.test.ts`**

Create `tests/tokens-history.test.ts` testing:
- `parseWindowDurationMs_handles_5h_weekly_custom_and_unknown`: `"5h"` -> `18_000_000`, `"weekly"` -> `604_800_000`, `"2h"` -> `7_200_000`, `"14d"` -> `1_209_600_000`, `"30m"` -> `1_800_000`, `"quota"` -> `null`.
- `computeWindowProgress_computes_bins_clamps_small_skew_and_rejects_expired_or_anomalous`:
  - Halfway through 5h window (`remainingMs = 2.5h`) -> `elapsedPercent: 50`, `progressBin: 10`.
  - Near end (`remainingMs = 1s`) -> `progressBin: 19`.
  - Minor future skew (`remainingMs = 5h + 30s`) -> clamps to `elapsedPercent: 0`, `progressBin: 0`.
  - Expired (`remainingMs = -1s`), huge skew (`remainingMs = 5h + 120s`), `resetAt: null`, or invalid date -> `null`.
- `computePaceComparison_uses_linear_pace_under_3_samples_and_median_at_3_plus`:
  - With `0` or `2` historical samples at 50% elapsed and `used = 30%` (`remaining = 70%`) -> `baselineKind: "pace"`, `baselinePercent: 50`, `deltaPercent: -20`, `signal: "under"`, `sampleCount: 2`, `historicalMedian` and `historicalMean` still populated when `n > 0` (`null` when `n === 0`).
  - With 4 historical samples `[60, 70, 70, 90]` at 50% elapsed and `used = 50%` -> `baselineKind: "median"`, `baselinePercent: 70`, `deltaPercent: -20`, `signal: "under"`, `historicalMedian: 70`, `historicalMean: 73`, `sampleCount: 4`.
  - Within `±5%` (`delta = -5`, `0`, `+5`) -> `signal: "on-pace"`; `delta = +6` -> `signal: "over"`; `delta = -6` -> `signal: "under"`.
- `sqliteHistoryStore_clusters_jittered_resets_deduplicates_bins_and_excludes_current_and_idle_windows`:
  - Uses `createSqliteHistoryStore(":memory:")`.
  - Records 3 completed prior 5h windows with slight `resetAt` jitter (`±2m`) across repeated polls in bin 10 -> each window produces exactly 1 sample in bin 10 (no poll-frequency bias), keeping latest `usedPercent` in that bin.
  - Records a rolling idle `0%`-used window (`remainingPercent: 100`) -> ignored (does not create a window or dilute median).
  - Records non-live snapshots (`status: "cached"`, `status: "stale"`, `status: "error"`) -> ignored.
  - Records a 4th (current) window at bin 10 -> `computePaces` excludes the 4th window from its own baseline (`sampleCount: 3`, median reflects only the 3 prior active windows).
- `resolveHistoryDbPath_prefers_env_override_then_xdg_state_home_then_default`: verifies `TOKENS_HISTORY_DB`, `XDG_STATE_HOME`, and fallback `~/.local/state/tokens/history.sqlite`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/tokens-history.test.ts`
Expected: FAIL because `dot_config/tokens/history.ts` does not exist yet.

- [ ] **Step 3: Implement `dot_config/tokens/history.ts`**

Implement all exported constants, types, pure helpers, and `createSqliteHistoryStore` using `Database` from `"bun:sqlite"`. Ensure parent directories are created (`mkdirSync(dirname(dbPath), { recursive: true })`) whenever `dbPath !== ":memory:"`, enable `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL` (skipped for `:memory:`), and `PRAGMA busy_timeout = 3000`, and wrap each snapshot recording in a transaction.

- [ ] **Step 4: Run tests and typecheck**

Run: `bun test tests/tokens-history.test.ts && bun run --cwd dot_config/tokens typecheck`
Expected: PASS and `tsc --noEmit` exits 0.

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/history.ts tests/tokens-history.test.ts
git commit -m "feat(tokens): add SQLite quota history store and pace comparison logic"
```

---

### Task 2: Model State, CLI `--record` Flag, and UI Pace Rendering (`model.ts`, `ui.ts`)

**Files:**
- Modify: `dot_config/tokens/model.ts`
- Modify: `dot_config/tokens/ui.ts`
- Modify: `tests/tokens-model.test.ts`

**Interfaces:**
- Consumes: `BucketPace` from `./history`
- Produces updates in `dot_config/tokens/model.ts`:
  - `ParsedArgs`: `{ help: boolean; record: boolean; intervalSeconds: number }`
  - `HarnessSnapshot`: add `paces?: Record<string, BucketPace>` (default `{}` in `createInitialState` and preserved on stale merges)
  - `DashboardState`: add `historyWarning: string | null`
  - `DashboardAction`: add `{ type: "pacesUpdate"; harnessName: string; paces: Record<string, BucketPace> }` and `{ type: "historyWarning"; message: string | null }`
  - `formatPaceCompact(pace: BucketPace, narrow: boolean): string`
  - `formatPaceDetail(bucketLabel: string, pace: BucketPace): string`

- [ ] **Step 1: Add failing tests in `tests/tokens-model.test.ts`**

Add tests asserting:
- `parseArgs_supports_record_and_rejects_record_with_interval`:
  - `parseArgs(["--record"])` -> `{ help: false, record: true, intervalSeconds: 60 }`.
  - `parseArgs(["--record", "--interval", "30"])` throws.
  - `parseArgs(["--interval", "30", "--record"])` throws.
- `formatPaceCompact_and_formatPaceDetail_render_under_over_neutral_and_cold_start`:
  - Under median (`-20%`, `median`): wide `"▼ -20% med"`, narrow `"▼-20%m"`.
  - Over median (`+15%`, `median`): wide `"▲ +15% med"`, narrow `"▲+15%m"`.
  - On-pace (`-3%`, `pace`): wide `"· -3% pace"`, narrow `"·-3%p"`; exact zero (`0%`, `median`): wide `"· 0% med"`, narrow `"·0%m"`.
  - Detail with `n=8`, `elapsed=50%`, `used=50%`, `med=70%`, `mean=68%`: `"5h  50% elapsed · 50% used · med 70% · mean 68% (n=8)"`.
  - Detail during cold start (`n=1`, `med=65%`, `mean=65%`, `pace`): `"5h  50% elapsed · 30% used · pace 50% (n=1/3)"`.
- `updateDashboard_preserves_historyWarning_across_configReload_and_updates_paces`:
  - Dispatching `historyWarning` sets sanitized `state.historyWarning`; subsequent `configReload` clears `configWarning` but keeps `historyWarning`.
  - Dispatching `pacesUpdate` attaches `paces` to the matching harness; subsequent transient `error` preserves prior `paces` alongside `buckets`.
- `formatHarnessLines_displays_pace_on_bucket_lines_and_history_stats_when_expanded`:
  - Collapsed row includes `▼ -20% med` on the `5h` bucket line.
  - Expanded row includes `50% elapsed · 50% used · med 70% · mean 68% (n=8)`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/tokens-model.test.ts`
Expected: FAIL because `record`, `historyWarning`, `pacesUpdate`, `formatPaceCompact`, and `formatPaceDetail` do not exist yet.

- [ ] **Step 3: Update `dot_config/tokens/model.ts` and `dot_config/tokens/ui.ts`**

- In `model.ts`: add `record` flag parsing (tracking `intervalSet` to reject `--record` + `--interval`), `paces?: Record<string, BucketPace>` on `HarnessSnapshot` (preserving `prev.paces` on stale merges), `historyWarning: string | null` on `DashboardState` (preserved across `configReload`), `pacesUpdate` + `historyWarning` reducer cases, and `formatPaceCompact` / `formatPaceDetail`.
- In `ui.ts`: render `formatPaceCompact` on each bucket line (adjusting `fixedCols` so bar widths stay clean on both wide and `<80` terminals), render `! history: ${state.historyWarning}` in header when present, and render `formatPaceDetail` lines in the expanded detail block for buckets with pace info.

- [ ] **Step 4: Run tests and typecheck**

Run: `bun test tests/tokens-*.test.ts && bun run --cwd dot_config/tokens typecheck`
Expected: PASS and `tsc --noEmit` exits 0.

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/model.ts dot_config/tokens/ui.ts tests/tokens-model.test.ts
git commit -m "feat(tokens): add pace indicators to dashboard model and OpenTUI view"
```

---

### Task 3: Live History Recording, Headless `--record` Mode, Launcher, CLI Tests, and QA Doc

**Files:**
- Modify: `dot_config/tokens/main.ts`
- Modify: `dot_local/bin/executable_tokens`
- Modify: `tests/tokens-cli.test.sh`
- Modify: `docs/qa/tokens.md`

**Interfaces:**
- Consumes: `createSqliteHistoryStore`, `resolveHistoryDbPath`, `computePaceComparison`, `computeWindowProgress` from `./history`
- Produces:
  - Live TUI recording + pace refresh (with linear-pace fallback if SQLite fails) in `dot_config/tokens/main.ts`
  - Headless non-TTY `tokens --record` mode in `dot_config/tokens/main.ts` and `dot_local/bin/executable_tokens`

- [ ] **Step 1: Add failing CLI tests in `tests/tokens-cli.test.sh`**

Add shell tests asserting:
- `executable_tokens --help` mentions `--record` and `TOKENS_HISTORY_DB`.
- `executable_tokens --record --interval 10` exits nonzero with clear stderr.
- `executable_tokens --record </dev/null` runs headless without a TTY and without `@opentui/core` (verified by pointing `XDG_CONFIG_HOME` at a temp dir containing `tokens/` copied *without* `node_modules/` plus `agent-launcher/select.ts`, and `AGENT_LAUNCHER_CONFIG` at a temp config with an unsupported harness, and `TOKENS_HISTORY_DB` at a temp sqlite path), exits 0, and creates the SQLite file.

- [ ] **Step 2: Run shell test to verify it fails**

Run: `bash tests/tokens-cli.test.sh`
Expected: FAIL because `executable_tokens` checks `node_modules/@opentui/core` and `main.ts` does not handle `--record` yet.

- [ ] **Step 3: Implement wiring in `main.ts`, `executable_tokens`, and update `docs/qa/tokens.md`**

- In `dot_local/bin/executable_tokens`: allow `--record` (alongside `--help` and `-h`) to exec `bun --no-install "$app/main.ts" "$@"` before checking `node_modules/@opentui/core`.
- In `dot_config/tokens/main.ts`:
  - Update `HELP` to document `--record` and `TOKENS_HISTORY_DB`.
  - Helper `openHistoryStoreSafe(dbPath)` returning `{ store: HistoryStore | null; warning: string | null }`.
  - Helper `computeSnapshotPaces(snapshot, store, nowMs)`: uses `store.computePaces(...)` when `store` is available, falling back to `computePaceComparison(bucket, nowMs, [])` (linear pace) if `store` is null or throws (catching and returning any warning).
  - If `options.record`: run headless (no TTY check, no OpenTUI import): read config, open `createSqliteHistoryStore(dbPath)`, run `coordinator.refreshAll`, record each live snapshot, print one sanitized line per harness (`<name>\t<status>\t<bucket summaries or error>`), close store, exit `0` unless every available supported harness failed (then exit `1`).
  - In TUI mode: open history store gracefully (dispatch `historyWarning` if open/write/read fails), on every `refreshResult` record live snapshots and attach `paces` before dispatching, on the 5s local refresh loop check if any harness's bucket `progressBin` changed (or if `paces` needs recomputing as time elapses) and dispatch `pacesUpdate`, and close the history store inside `finally`.
- Update `docs/qa/tokens.md` with manual QA checks for `tokens --record`, `TOKENS_HISTORY_DB`, cold-start `pace` -> historical `med` transition, and expanded detail stats.

- [ ] **Step 4: Run all tests and typecheck**

Run:
```bash
bash tests/tokens-cli.test.sh && bash tests/bun-project-dependencies.test.sh && bun test tests/tokens-*.test.ts && bun run --cwd dot_config/tokens typecheck && bun test tests/*.test.ts
```
Expected: all tokens tests, CLI tests, dependency tests, typecheck, and all 300+ TypeScript tests PASS.

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/main.ts dot_local/bin/executable_tokens tests/tokens-cli.test.sh docs/qa/tokens.md
git commit -m "feat(tokens): wire SQLite history recording and headless --record mode"
```
