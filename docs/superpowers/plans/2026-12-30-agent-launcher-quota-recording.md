# Agent-Launcher Quota Recording Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Trigger a detached, 15-minute-throttled single-harness `tokens --record` check whenever the `a` agent launcher starts an agent, sharing per-harness check freshness and rate-limit backoffs with the `tokens` dashboard via `history.sqlite`.

**Architecture:** Extend `tokens` CLI argument parsing with `--harness` and `--if-older-than` (valid only with `--record`), add a 3NF `quota_checks` table in `history.sqlite` with atomic `BEGIN IMMEDIATE` claim/record helpers shared between `--record` and the TUI dashboard, and spawn `tokens --record --harness <name> --if-older-than 900` detached with ignored stdio from `dot_config/agent-launcher/select.ts` on real launches.

**Tech Stack:** TypeScript on Bun (`bun:test`, `bun:sqlite`, `node:child_process`), bash/zsh shell tests.

**Spec:** `docs/superpowers/specs/2026-12-30-agent-launcher-quota-recording-design.md`

## Global Constraints

- Zero new runtime dependencies; `tokens --record` MUST work headless without a TTY or `@opentui/core`.
- 3NF SQLite table (`quota_checks`) in `history.sqlite` using `BEGIN IMMEDIATE` transactions under WAL mode and `busy_timeout = 3000`.
- Default launcher freshness threshold is `900` seconds (15 minutes).
- Works identically on Linux and macOS under both bash and zsh.
- Unit tests MUST be fast, deterministic, and use fakes or `:memory:` SQLite (never real hosts, real APIs, or the user's real `~/.local/state/tokens/history.sqlite`).
- `--export` and `--sync` wire format MUST stay unchanged.

## Review Focus

- **0%-used quota window still throttles:** `recordLiveSnapshot` skips `quota_windows` when `usedPercent === 0`, so `quota_checks` MUST still stamp `checked_at_ms` and skip repeat `--if-older-than` runs within the cooldown (pinned in Task 2).
- **Concurrent launches don't double-poll:** Two `tokens --record --if-older-than` runs starting simultaneously MUST coordinate atomically via `BEGIN IMMEDIATE` before network/subprocess calls so only one polls (pinned in Task 2).
- **Rate-limit backoff longer than cooldown:** A collector returning `retryAtMs` beyond `checked_at_ms + minAgeMs` (e.g. 30m `Retry-After` vs 15m cooldown) MUST keep skipping until `retryAtMs` passes, and a later non-rate-limited check clears `retry_at_ms` (pinned in Task 2).
- **Command substitution and noisy/failing/missing `tokens`:** A slow `tokens` child MUST NOT cause `$(a ...)` to hang, and missing, failing, or noisy `tokens` MUST NOT leak to stdout/stderr or alter `a`'s exit code (pinned in Task 4).
- **Logical harness name vs command binary & non-launch modes:** `a` MUST pass the configured logical harness name (e.g. `agy`, not `fake-agy`), MUST NOT trigger `tokens` on `--dry-run`/`--list`/`--help`/errors, and `tokens --record --harness <unknown>` MUST exit nonzero with an error (pinned in Tasks 3 and 4).

---

### Task 1: Parse `--harness` and `--if-older-than` options in `tokens`

**Files:**
- Modify: `dot_config/tokens/model.ts`
- Test: `tests/tokens-model.test.ts`

**Interfaces:**
- Consumes: existing `parsePositiveInteger` helper in `dot_config/tokens/model.ts`.
- Produces:
  ```ts
  export interface ParsedArgs {
    help: boolean;
    record: boolean;
    backfill: boolean;
    sync: boolean;
    exportHistory: boolean;
    intervalSeconds: number;
    harness: string | null;
    ifOlderThanSeconds: number | null;
  }
  export function parseArgs(argv: readonly string[]): ParsedArgs;
  ```

- [ ] **Step 1: Write failing tests in `tests/tokens-model.test.ts`**

Update existing `parseArgs` `toEqual` objects in `tests/tokens-model.test.ts` to include `harness: null, ifOlderThanSeconds: null`, and add:

```ts
test("parseArgs_supports_harness_and_if_older_than_only_with_record", () => {
  const base = {
    help: false,
    record: true,
    backfill: false,
    sync: false,
    exportHistory: false,
    intervalSeconds: 300,
    harness: null,
    ifOlderThanSeconds: null,
  };
  expect(parseArgs(["--record", "--harness", "claude"])).toEqual({ ...base, harness: "claude" });
  expect(parseArgs(["--record", "--harness=agy", "--if-older-than=900"])).toEqual({
    ...base,
    harness: "agy",
    ifOlderThanSeconds: 900,
  });
  expect(parseArgs(["--if-older-than", "60", "--record"])).toEqual({
    ...base,
    ifOlderThanSeconds: 60,
  });

  // Help wins even if other flags are present.
  expect(parseArgs(["--help", "--harness", "claude"]).help).toBe(true);

  // Validation errors: missing/blank/non-positive values or missing --record.
  expect(() => parseArgs(["--harness", "claude"])).toThrow("--harness requires --record");
  expect(() => parseArgs(["--if-older-than", "900"])).toThrow("--if-older-than requires --record");
  expect(() => parseArgs(["--sync", "--harness", "claude"])).toThrow("--harness requires --record");
  expect(() => parseArgs(["--backfill", "--if-older-than", "60"])).toThrow("--if-older-than requires --record");
  expect(() => parseArgs(["--record", "--harness"])).toThrow("--harness requires a value");
  expect(() => parseArgs(["--record", "--harness="])).toThrow("--harness requires a non-empty");
  expect(() => parseArgs(["--record", "--harness", "  "])).toThrow("--harness requires a non-empty");
  expect(() => parseArgs(["--record", "--if-older-than"])).toThrow("--if-older-than requires a value");
  expect(() => parseArgs(["--record", "--if-older-than", "0"])).toThrow("--if-older-than");
  expect(() => parseArgs(["--record", "--if-older-than", "-5"])).toThrow("--if-older-than");
  expect(() => parseArgs(["--record", "--if-older-than=abc"])).toThrow("--if-older-than");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/tokens-model.test.ts`
Expected: FAIL because `parseArgs` rejects `--harness` / `--if-older-than` and omits the new fields.

- [ ] **Step 3: Implement `--harness` and `--if-older-than` parsing in `dot_config/tokens/model.ts`**

Extend `ParsedArgs` with `harness: string | null` and `ifOlderThanSeconds: number | null`. In `parseArgs`:
- Parse `--harness <val>` and `--harness=<val>`, trimming and rejecting missing/blank values (`--harness requires a value` / `--harness requires a non-empty harness name`).
- Parse `--if-older-than <val>` and `--if-older-than=<val>`, validating with `parsePositiveInteger(..., "--if-older-than")`.
- When `!help`, reject `harness !== null && !modes.has("--record")` with `--harness requires --record` and `ifOlderThanSeconds !== null && !modes.has("--record")` with `--if-older-than requires --record` (after checking mode conflicts so `--record --backfill` keeps its conflict message).

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/tokens-model.test.ts`
Expected: PASS (all tests in `tests/tokens-model.test.ts`).

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/model.ts tests/tokens-model.test.ts
git commit -m "feat(tokens): parse --harness and --if-older-than for --record"
```

---

### Task 2: Track per-harness check freshness and rate-limit backoffs in `history.ts`

**Files:**
- Modify: `dot_config/tokens/history.ts`
- Test: `tests/tokens-history.test.ts`

**Interfaces:**
- Consumes: `resolveCollectorKind` from `dot_config/tokens/collectors/registry.ts`, `HarnessSnapshot` from `dot_config/tokens/model.ts`.
- Produces:
  ```ts
  export interface HistoryStore {
    // existing methods unchanged, plus:
    /** Atomically claims a quota check if older than minAgeMs and not rate-limited. */
    claimCheck(harness: string, nowMs: number, minAgeMs: number): boolean;
    /** Monotonically records a check timestamp and optional rate-limit retryAtMs. */
    recordCheck(harness: string, checkedAtMs: number, retryAtMs: number | null): void;
  }

  export interface RecordBatchOptions {
    ifOlderThanSeconds?: number | null;
  }

  export async function runRecordBatch(
    harnesses: readonly HarnessConfig[],
    ctx: CollectorContext,
    store: HistoryStore,
    options?: RecordBatchOptions,
  ): Promise<RecordBatchResult>;
  ```

- [ ] **Step 1: Write failing tests in `tests/tokens-history.test.ts`**

Update `throwingStore` to stub `claimCheck: () => true` and `recordCheck: () => {}`, and add tests covering:
1. `sqliteHistoryStore_claimCheck_enforces_freshness_window_rate_limit_backoff_and_ignores_older_updates`:
   - First `claimCheck("claude", 1_000, 900_000)` returns `true`.
   - Immediate second `claimCheck("claude", 1_000 + 899_999, 900_000)` returns `false` (covers concurrent/rapid launches).
   - Independent harness `claimCheck("agy", 1_500, 900_000)` returns `true`.
   - At `1_000 + 900_000`, `claimCheck("claude", 901_000, 900_000)` returns `true`.
   - `recordCheck("claude", 901_000, 901_000 + 1_800_000)` (30m rate-limit backoff) causes `claimCheck("claude", 901_000 + 960_000, 900_000)` (16m later) to return `false`, while at `901_000 + 1_800_000` it returns `true`.
   - Out-of-order `recordCheck("claude", 500_000, null)` does not overwrite newer `checked_at_ms` or active `retry_at_ms`.
   - `exportWindows()` remains empty (check rows are not exported in sync payloads).
2. `runRecordBatch_with_ifOlderThanSeconds_skips_fresh_0_percent_and_rate_limited_harnesses_with_exit_0`:
   - First `runRecordBatch([agyHarness], ctxAt(t0, remainingFraction=1.0), store, { ifOlderThanSeconds: 900 })`: polls once (`runCount === 1`), records 0%-used live snapshot (no `quota_windows` row created), stamps `quota_checks`, exits `0`.
   - Second `runRecordBatch([agyHarness], ctxAt(t0 + 60_000), store, { ifOlderThanSeconds: 900 })`: skips without calling `runner.run` (`runCount === 1`), outputs line matching `agy\tskipped\tchecked recently`, exits `0`.
   - Plain `runRecordBatch([agyHarness], ctxAt(t0 + 60_000), store)` (no `ifOlderThanSeconds`): polls immediately (`runCount === 2`) and updates `quota_checks`.
   - Rate-limited Claude response (HTTP 429 with `retryAfter: "1800"`): `runRecordBatch` records `retry_at_ms`; a follow-up `runRecordBatch` 16 minutes later with `ifOlderThanSeconds: 900` skips without calling `http.get` and exits `0`.
   - Read-only / throwing `claimCheck` surfaces in `writeErrors`, sets `exitCode === 1`, and does NOT poll the harness.
3. `sqliteHistoryStore_claimCheck_serializes_concurrent_processes_via_begin_immediate`:
   - Spawn a child Bun process against a temp SQLite file holding `BEGIN IMMEDIATE` for 150ms after claiming `"claude"` at `t0`, while the parent calls `claimCheck("claude", t0 + 50, 900_000)` concurrently; parent waits for the lock (no `SQLITE_BUSY`) and returns `false`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/tokens-history.test.ts`
Expected: FAIL (`claimCheck` / `recordCheck` do not exist).

- [ ] **Step 3: Implement `quota_checks`, `claimCheck`, `recordCheck`, and `runRecordBatch` throttling in `dot_config/tokens/history.ts`**

In `SCHEMA_SQL`, add:
```sql
CREATE TABLE IF NOT EXISTS quota_checks (
  harness TEXT PRIMARY KEY,
  checked_at_ms INTEGER NOT NULL,
  retry_at_ms INTEGER
);
```
Implement in `createSqliteHistoryStore`:
- `claimCheck(harness, nowMs, minAgeMs)` inside `db.transaction(...).immediate`: select `checked_at_ms, retry_at_ms` from `quota_checks WHERE harness = ?1`; return `false` if `row && (row.checked_at_ms + minAgeMs > nowMs || (row.retry_at_ms !== null && row.retry_at_ms > nowMs))`; otherwise upsert `(harness, nowMs, NULL)` and return `true`.
- `recordCheck(harness, checkedAtMs, retryAtMs)` inside `db.transaction(...).immediate`: upsert keeping `MAX(checked_at_ms, excluded.checked_at_ms)` and updating `retry_at_ms` to `MAX` when non-null, clearing to `NULL` only when `excluded.checked_at_ms >= quota_checks.checked_at_ms`.

In `runRecordBatch(harnesses, ctx, store, options)`:
- When `options?.ifOlderThanSeconds != null`: for each harness, if `ctx.which(harness.command) !== null && resolveCollectorKind(harness) !== "unsupported"`, call `store.claimCheck(harness.name, ctx.now(), options.ifOlderThanSeconds * 1_000)` inside `try/catch` (on throw, push to `writeErrors` and exclude from polling; on `false`, mark skipped and exclude from polling).
- Poll only non-skipped harnesses; emit lines in input harness order (`${sanitizeTerminalText(harness.name, 32)}\tskipped\tchecked recently` for skipped ones).
- For every polled harness whose snapshot status is not `"missing"` or `"unsupported"`, call `store.recordCheck(snapshot.name, nowMs, snapshot.retryAtMs ?? null)` inside `try/catch` (recording errors into `writeErrors`) alongside `recordLiveSnapshot` when `status === "live" && source === "live"`.
- Keep exit code `0` when all targeted harnesses were skipped and `writeErrors.length === 0`.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/tokens-history.test.ts`
Expected: PASS (all tests in `tests/tokens-history.test.ts`).

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/history.ts tests/tokens-history.test.ts
git commit -m "feat(tokens): track per-harness check freshness and rate-limit backoffs"
```

---

### Task 3: Wire `--harness`, `--if-older-than`, and dashboard check recording in `tokens`

**Files:**
- Modify: `dot_config/tokens/main.ts`
- Test: `tests/tokens-cli.test.sh`

**Interfaces:**
- Consumes:
  - `ParsedArgs.{harness, ifOlderThanSeconds}` from `dot_config/tokens/model.ts`
  - `HistoryStore.recordCheck` and `runRecordBatch(..., options)` from `dot_config/tokens/history.ts`
- Produces:
  - CLI: `tokens --record [--harness NAME] [--if-older-than SECONDS]` (headless, exits `0` on fresh skip, exits `1` on unknown harness or invalid args)
  - Shared `quota_checks` updates when the `tokens` TUI dashboard polls harnesses.

- [ ] **Step 1: Write failing CLI tests in `tests/tokens-cli.test.sh`**

Append headless tests to `tests/tokens-cli.test.sh` (using a fake `agy` binary in `$test_root/bin` that prints valid `agy usage --json` with `remaining_fraction: 1.0` and logs each invocation to a file):
- `--harness` or `--if-older-than` without `--record` exits nonzero mentioning the flag.
- `--record --harness unknown` exits nonzero mentioning `unknown harness`.
- `--record --harness agy --if-older-than 900` runs headless without `@opentui/core`, invokes fake `agy` once (even with 0% used), and creates `history.sqlite`.
- A second `--record --harness agy --if-older-than 900` against the same DB exits `0`, prints `skipped`, and does NOT invoke fake `agy` a second time.
- A plain `--record --harness agy` (no `--if-older-than`) invokes fake `agy` immediately (invocation count becomes 2).

- [ ] **Step 2: Run CLI test to verify it fails**

Run: `bash tests/tokens-cli.test.sh`
Expected: FAIL on the new `--harness` / `--if-older-than` assertions.

- [ ] **Step 3: Wire options and dashboard check recording in `dot_config/tokens/main.ts`**

1. Update `HELP` usage line and options list to document `--harness NAME` and `--if-older-than SECONDS` (for `--record`).
2. Update `runRecordOnce(harnesses, ctx, dbPath, options: { harness: string | null; ifOlderThanSeconds: number | null })`:
   - If `options.harness !== null`, find the matching harness in `harnesses` by exact `name`; if missing, throw `new Error(\`unknown harness: ${options.harness}\`)`; otherwise pass `[matched]` to `runRecordBatch`.
   - Pass `{ ifOlderThanSeconds: options.ifOlderThanSeconds }` to `runRecordBatch`.
3. In the dashboard's `refreshQuotas`:
   - Add a small helper `recordCheckSafe(harnessName: string, nowMs: number, retryAtMs: number | null)` that calls `historyStore?.recordCheck(harnessName, nowMs, retryAtMs)` in a `try/catch`, routing any error to `updateHistoryWarn({ wrote: true, writeError: ... })`.
   - Call `recordCheckSafe(harnessName, nowMs, null)` inside `onStart`.
   - Call `recordCheckSafe(snapshot.name, nowMs, snapshot.retryAtMs ?? null)` inside `onResult` when `snapshot.status !== "missing" && snapshot.status !== "unsupported"`.

- [ ] **Step 4: Run CLI and TS tests to verify they pass**

Run: `bash tests/tokens-cli.test.sh && bun test tests/tokens-*.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/main.ts tests/tokens-cli.test.sh
git commit -m "feat(tokens): support --harness and --if-older-than in CLI and sync dashboard checks"
```

---

### Task 4: Trigger detached single-harness quota check from `a` agent launcher

**Files:**
- Modify: `dot_config/agent-launcher/select.ts`
- Test: `tests/agent-launcher.test.ts`
- Test: `tests/agent-launcher-shell.test.sh`

**Interfaces:**
- Consumes: `tokens --record --harness <name> --if-older-than <seconds>` from Task 3.
- Produces:
  ```ts
  export const DEFAULT_QUOTA_REFRESH_AGE_SECONDS = 900;

  export interface QuotaTriggerDeps {
    which: (command: string) => string | null;
    spawn: (command: string, args: string[]) => void;
  }

  export function triggerQuotaCheck(
    harnessName: string,
    deps: QuotaTriggerDeps,
    maxAgeSeconds?: number,
  ): boolean;
  ```

- [ ] **Step 1: Write failing unit and shell tests**

In `tests/agent-launcher.test.ts`, add tests for `triggerQuotaCheck`:
- Spawns `<tokensPath> ["--record", "--harness", "claude", "--if-older-than", "900"]` and returns `true` when `which("tokens")` finds a binary.
- Returns `false` without calling `spawn` when `which("tokens")` returns `null`.
- Catches synchronous `spawn` errors and returns `false` without throwing.

In `tests/agent-launcher-shell.test.sh`:
- Install a fake `tokens` binary in `$tmp_dir/bin/tokens` at the top of the script (logging argv to `$FAKE_TOKENS_LOG` before sleeping `$FAKE_TOKENS_SLEEP` and exiting `$FAKE_TOKENS_EXIT`) so every existing shell test is isolated from the host's real `tokens` and `history.sqlite`.
- Add `test_launches_trigger_detached_quota_check_without_blocking_or_polluting_output`:
  - Interactive `a`, one-shot `a "hello"`, and `a -c` each invoke `tokens --record --harness <logical-name> --if-older-than 900` (verifying logical name `agy` / `claude`, not `fake-agy` / `fake-claude`), even when `FAKE_TOKENS_SLEEP=2` and `a` is captured via command substitution `out=$(a "hello" 2>"$err")` (verifying command substitution returns before the 2s sleep completes, stdout/stderr contain zero output from `tokens`, and polling briefly for the logged argv line).
  - `--dry-run`, `--list`, `--help`, and error exits do NOT invoke `tokens`.
  - When `tokens` exits nonzero and prints noise to stdout/stderr, or when `tokens` is absent from a restricted `PATH` containing only `bun` and the fake harness dir (excluding `~/.local/bin`), `a` still succeeds with the harness's exact stdout, stderr, and exit code.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/agent-launcher.test.ts && bash tests/agent-launcher-shell.test.sh`
Expected: FAIL (`triggerQuotaCheck` is not exported, and `a` does not invoke `tokens`).

- [ ] **Step 3: Implement `triggerQuotaCheck` and wire launch-mode detached spawn in `dot_config/agent-launcher/select.ts`**

1. Import `spawn` from `"node:child_process"`.
2. Export `DEFAULT_QUOTA_REFRESH_AGE_SECONDS = 900`, `QuotaTriggerDeps`, and `triggerQuotaCheck(harnessName, deps, maxAgeSeconds = DEFAULT_QUOTA_REFRESH_AGE_SECONDS)`.
3. In `if (import.meta.main)`, after `parsed.mode === "dry-run"` returns (so only `mode === "launch"` reaches it) and alongside `recordSession`:
   ```ts
   triggerQuotaCheck(selection.harness.name, {
     which: command => Bun.which(command),
     spawn: (command, args) => {
       const child = spawn(command, args, { detached: true, stdio: "ignore" });
       child.on("error", () => {});
       child.unref();
     },
   });
   ```

- [ ] **Step 4: Run unit tests and shell tests under both bash and zsh**

Run:
```bash
bun test tests/agent-launcher.test.ts tests/tokens-*.test.ts
bash tests/agent-launcher-shell.test.sh
bash tests/tokens-cli.test.sh
if command -v zsh >/dev/null 2>&1; then zsh tests/agent-launcher-shell.test.sh; fi
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/agent-launcher/select.ts tests/agent-launcher.test.ts tests/agent-launcher-shell.test.sh
git commit -m "feat(agent-launcher): trigger throttled tokens quota check on launch

When the tokens dashboard is closed, quota history stops updating. Launching an
agent via \`a\` now fires a detached single-harness \`tokens --record\` check
throttled to 15 minutes so history keeps collecting without delaying startup."
```
