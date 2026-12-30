# tokens Cross-Machine History Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every machine a complete local quota history by pulling compact summaries from the other Rex hosts.

**Architecture:** `history.ts` gains whole-history export and import, sharing one newest-reading-wins write path with the backfill. A new `sync.ts` encodes the payload and drives `rex` through the existing `ProcessRunner`. The dashboard runs `tokens --sync` as a detached child, so it never blocks the UI and still closes its remote sessions if the user quits.

**Tech Stack:** Bun (`>=1.4.0`), `bun:sqlite`, TypeScript (strict), `bun:test`, Bash, Rex CLI.

**Spec:** [2026-12-29-tokens-sync-design.md](../specs/2026-12-29-tokens-sync-design.md)

## Global Constraints

- No new dependencies and no SQLite schema change.
- Unit tests use `:memory:` SQLite and a fake `ProcessRunner`; no network, Rex, or real session logs.
- `--sync` and `--export` run without a TTY and without `@opentui/core`. Each conflicts with every other mode flag and with `--interval`.
- Do not use `rex cp`; the Mac Mini's Rex server does not support it.
- Never transfer transcripts or credentials.
- No emojis in the UI.

## Review Focus

- **A machine is asleep:** the others still merge, and the warning names only that machine (Task 2).
- **Weekly windows stored as `codex:primary`:** they never affect 5h baselines or merge into 5h windows (Task 1).
- **Captured output is wrapped or cut short:** wrapped text decodes; incomplete text is rejected with no writes (Task 2).
- **A peer has an older `tokens` without `--export`:** report that machine as failed and still close its session (Task 2).
- **One machine appears under two labels, as on the MacBook Pro:** it is exported once (Task 2).

---

### Task 1: Mergeable history store

**Files:**
- Modify: `dot_config/tokens/history.ts`
- Test: `tests/tokens-history.test.ts`

**Interfaces:**
- Produces on `HistoryStore`:
  - `exportWindows(): BackfillWindowRecord[]`
  - `importWindows(records: readonly BackfillWindowRecord[]): number`, which returns the number of windows written and uses one immediate transaction.

- [ ] **Step 1: Write failing tests**
  - `sqliteHistoryStore_excludes_weekly_windows_from_5h_baseline_under_same_bucket_id`: import three completed weekly records and one completed 5h record (40% in every bin), all `codex` / `codex:primary`. For a later 5h bucket, `getHistoricalBinUsedPercents` equals `[40]`.
  - `sqliteHistoryStore_keeps_5h_and_weekly_windows_with_same_reset_separate`: import both durations with the same reset. `exportWindows()` has length 2.
  - `importWindows_keeps_newest_reading_regardless_of_order`: machine A has bin 5 = 34 at `t5`, carried to bin 10 with timestamp `t5`. Machine B has bin 10 = 100 at `t10`. Import A then B into one store and B then A into another. Both exports are equal, with bin 5 = 34 and bin 10 = 100.
  - `importWindows_keeps_higher_percentage_when_timestamps_tie`: 40 and 60 at the same timestamp give 60 in either order.
  - `importWindows_is_idempotent_and_round_trips_export`: importing `a.exportWindows()` twice into `b` makes `b.exportWindows()` equal `a.exportWindows()`.
  - `importWindows_rolls_back_every_record_when_one_write_fails`: a valid record followed by one with `harness: null as unknown as string` throws and leaves `exportWindows()` empty.

- [ ] **Step 2: Run and confirm failure**

  Run: `bun test tests/tokens-history.test.ts`
  Expected: the new tests fail; existing tests pass.

- [ ] **Step 3: Implement**
  - Add `duration_ms` equality to `findWindowStmt` and `queryHistoricalBinStmt`. In `backfillCodexSessions`, also require equal `durationMs` when finding a pending window.
  - Replace the two backfill sample statements with one used for observed, carried, and imported readings. On conflict, update when the incoming timestamp is newer, or equal with a higher percentage.
  - Move the body of `recordWindowBinsTransaction` into a plain function shared by `recordWindowBins` and `importWindows`.
  - Order `exportWindows()` by harness, bucket, duration, and reset time, with bins ascending. Omit `synthetic`.

- [ ] **Step 4: Run and confirm success**

  Run: `bun test tests/tokens-history.test.ts`
  Expected: PASS, including `backfillCodexSessions_preserves_newer_live_samples_in_both_observed_and_carried_forward_bins`.

- [ ] **Step 5: Commit** as `fix(tokens): separate quota windows by duration and merge by newest reading`.

### Task 2: Payload and Rex sync

**Files:**
- Create: `dot_config/tokens/sync.ts`
- Create: `tests/tokens-sync.test.ts`

**Interfaces:**
- Consumes: `exportWindows`, `importWindows`, `BackfillWindowRecord`, `clusterToleranceMs`, `ProcessRunner`.
- Produces:

```ts
export function encodeHistory(records: readonly BackfillWindowRecord[]): string;
export function decodeHistory(text: string): BackfillWindowRecord[]; // throws on any invalid content
export interface PeerSyncResult { label: string; windows: number; error: string | null }
export function syncHistory(deps: {
  runner: ProcessRunner;
  store: HistoryStore;
}): Promise<PeerSyncResult[]>; // [] when there are no other machines; throws if local Rex fails
```

- [ ] **Step 1: Write failing codec tests**
  - `decodeHistory_reads_payload_with_surrounding_output_and_wrapped_lines`: add leading text and insert `\r\n` every 80 characters. The result equals the original records.
  - `decodeHistory_rejects_truncated_missing_and_unsupported_payloads`: dropping the end marker, passing `""`, and changing the version to 2 all throw. The last error contains `version`.
  - `decodeHistory_rejects_out_of_range_values`: reject bin 20, 101%, a non-integer timestamp, a non-positive duration, and a reading outside its window by more than `clusterToleranceMs(durationMs) + 60_000`.

- [ ] **Step 2: Write failing sync tests** with a fake runner that answers by argv and records its calls
  - `syncHistory_merges_reachable_peers_when_another_is_unreachable`: Mac Mini `whoami` exits 1 and MacBook Pro returns one window. The Mini result has an error, the MacBook result is `{ windows: 1, error: null }`, and the store has one window.
  - `syncHistory_exports_each_machine_once_and_skips_itself`: two labels share a host ID and a third has the local ID. `rex new` runs once, using the first label.
  - `syncHistory_closes_remote_session_when_export_fails_or_output_is_invalid`: for exit code 1 and for truncated output, the result has an error, the store is empty, and `rex -S LABEL kill SESSION` ran.
  - `syncHistory_returns_empty_without_hosts`: result is `[]` and `rex new` never runs.

- [ ] **Step 3: Run and confirm failure**

  Run: `bun test tests/tokens-sync.test.ts`
  Expected: FAIL because `sync.ts` does not exist.

- [ ] **Step 4: Implement `sync.ts`**
  - Payload: `TOKENS-HISTORY:1:<base64 of gzipped JSON>:END`. Remove all whitespace before matching. Validate every record before returning.
  - Read the local ID with `rex whoami --json` and labels from `.hosts[].host.label` in `rex hosts --json`. Query peer IDs in parallel, then keep the first label for each ID.
  - Per peer, in parallel, always with `-S LABEL`:
    1. `new tokens-sync --keep-open --json -- sh -c SCRIPT`; read `.session_id` and `.initial_windows[0].block_ids[0]`.
    2. `wait -s SESSION --json BLOCK --for 120s`; require `.exit_code` 0.
    3. `capture -s SESSION -b BLOCK --trim --unwrap`, then decode and import.
    4. `kill SESSION` in `finally`. A cleanup failure is reported as that peer's error.
  - `SCRIPT` is `export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:$PATH"; exec tokens --export`.
  - Process timeouts: 135 seconds for `wait`, 30 seconds for `capture`, 15 seconds for the rest.
  - Keep errors short: `unreachable`, `timed out`, `export failed (exit N)`, `invalid history: <reason>`, `session cleanup failed`.

- [ ] **Step 5: Run and confirm success**

  Run: `bun test tests/tokens-sync.test.ts`
  Expected: PASS.

- [ ] **Step 6: Commit** as `feat(tokens): exchange quota history between Rex hosts`.

### Task 3: CLI and dashboard

**Files:**
- Modify: `dot_config/tokens/model.ts`, `dot_config/tokens/main.ts`, `dot_config/tokens/ui.ts`, `dot_local/bin/executable_tokens`, `docs/qa/tokens.md`
- Test: `tests/tokens-model.test.ts`, `tests/tokens-cli.test.sh`

**Interfaces:**
- Consumes: `encodeHistory`, `syncHistory`.
- Produces: `ParsedArgs.sync: boolean`, `ParsedArgs.exportHistory: boolean`, `DashboardState.syncWarning: string | null`, and action `{ type: "syncWarning"; message: string | null }`.

- [ ] **Step 1: Write failing tests**
  - `parseArgs_supports_sync_and_export_and_rejects_conflicts`: each flag sets only its own field. Every pair among `--record`, `--backfill`, `--sync`, and `--export`, and each with `--interval 30`, throws. Update existing exact-object expectations with the two new false fields.
  - `updateDashboard_preserves_syncWarning_across_configReload_and_clears_it_on_success`: set `Mac Mini: unreachable`, reload config, expect it unchanged, then dispatch `null` and expect `null`.
  - In `tokens-cli.test.sh`, using the existing headless setup and fake Codex logs: `--export </dev/null` exits 0 and prints `TOKENS-HISTORY:1:`. With a fake `rex` first on `PATH` that returns a host ID and an empty host list, `--sync </dev/null` exits 3 and mentions `no other Rex hosts`.

- [ ] **Step 2: Run and confirm failure**

  Run: `bun test tests/tokens-model.test.ts; bash tests/tokens-cli.test.sh`
  Expected: both fail on the unknown options or missing state.

- [ ] **Step 3: Implement the commands**
  - `--export`: run the local Codex backfill, then print only the payload.
  - `--sync`: run the local Codex backfill, then `syncHistory`. Print `LABEL: N windows` to stdout and `LABEL: ERROR` to stderr. Exit 0 if all succeeded, 1 on any failure, and 3 when there are no other machines.
  - Add both flags to the launcher's headless list and to the help text.

- [ ] **Step 4: Implement the dashboard**
  - After the first refresh starts, if `Bun.which("rex")` finds Rex, start the same entry point with `--sync` through `node:child_process` `spawn`, with `detached: true`, stdin and stdout ignored, and stderr piped. Call `unref()` and do not add it to `activeChildren`, so quitting does not interrupt remote cleanup.
  - On exit 0 or 3, clear `syncWarning`. Otherwise set it from the stderr lines joined with ` · `. Ignore the result if the dashboard has closed.
  - After any exit, recompute pace markers for every harness, even if its progress bin has not changed. Share this code with `triggerLocalRefresh`.
  - Render `! sync: ...` beside the existing warnings.

- [ ] **Step 5: Add QA checks to `docs/qa/tokens.md`:** a second sync leaves window and bin counts unchanged; an asleep machine produces only a warning; the dashboard accepts input during a sync; quitting mid-sync leaves no `tokens-sync` session on any peer.

- [ ] **Step 6: Run everything**

  Run: `for f in tests/*.test.sh; do bash "$f" || exit 1; done; bun test tests/*.test.ts`
  Expected: all pass.

- [ ] **Step 7: Commit** as `feat(tokens): sync quota history when the dashboard opens`.

### Task 4: Roll out and seed all four machines

This changes real machines. Confirm with the user before Step 2.

- [ ] **Step 1:** Inspect `chezmoi diff` on all four machines. Stop if it shows package removals or changes unrelated to `tokens`.
- [ ] **Step 2:** Run `czsync`. Expected: all four machines report `applied`.
- [ ] **Step 3:** The Mini PC's `init.lua` defines its hosts, but its running server has not loaded them. Run `rex -S "Mini PC" config reload`. Expected: `rex hosts` on the Mini PC lists the other three machines. Do not restart the server without asking the user.
- [ ] **Step 4:** Back up this machine's history with SQLite `VACUUM INTO`, then run `tokens --sync` on each machine in turn, and once more on this one.
- [ ] **Step 5:** Compare `codex:primary` 5h and `codex:secondary` weekly window counts on every machine. Expected: at least 78 and 19 (the 2026-12-29 measurement), and matching across machines apart from windows recorded during the rollout.
- [ ] **Step 6:** Run the new QA checks and confirm that no `tokens-sync` sessions remain.
