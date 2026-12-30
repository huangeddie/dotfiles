import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { HarnessConfig } from "../dot_config/agent-launcher/select";
import type { CollectorContext } from "../dot_config/tokens/collectors/registry";
import type { FileEntry, FileSystem } from "../dot_config/tokens/collectors/types";
import {
  backfillCodexSessions,
  clusterToleranceMs,
  computePaceComparison,
  computeWindowProgress,
  createSqliteHistoryStore,
  isTrackableHarness,
  parseWindowDurationMs,
  resolveHistoryDbPath,
  runRecordBatch,
  type BackfillWindowRecord,
  type HistoryStore,
} from "../dot_config/tokens/history";
import type { HarnessSnapshot, QuotaBucket } from "../dot_config/tokens/model";

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function makeBucket(overrides: Partial<QuotaBucket> = {}): QuotaBucket {
  return {
    id: "five_hour",
    group: "Claude",
    label: "5h",
    window: "5h",
    remainingPercent: 50,
    resetAt: "2026-12-30T05:00:00Z",
    primary: true,
    ...overrides,
  };
}

function makeSnapshot(
  buckets: QuotaBucket[],
  overrides: Partial<HarnessSnapshot> = {},
): HarnessSnapshot {
  return {
    name: "claude",
    command: "claude",
    models: [{ name: "opus", effort: "high" }],
    status: "live",
    source: "live",
    plan: "max",
    credits: null,
    buckets,
    localTokens: null,
    lastSuccessAtMs: Date.parse("2026-12-30T02:30:00Z"),
    lastAttemptAtMs: Date.parse("2026-12-30T02:30:00Z"),
    error: null,
    refreshing: false,
    ...overrides,
  };
}

const CODEX_RESET_MS = Date.parse("2026-12-26T05:00:00Z");

/** Builds a codex:primary window from [bin, usedPercent, sampledAtMs] readings. */
function makeWindow(
  readings: readonly (readonly [number, number, number])[],
  overrides: Partial<BackfillWindowRecord> = {},
): BackfillWindowRecord {
  return {
    harness: "codex",
    bucketId: "codex:primary",
    windowKind: "5h",
    durationMs: FIVE_HOURS_MS,
    resetAtMs: CODEX_RESET_MS,
    bins: new Map(readings.map(([bin, usedPercent, sampledAtMs]) => [bin, { usedPercent, sampledAtMs }])),
    ...overrides,
  };
}

function importInto(...batches: BackfillWindowRecord[][]): BackfillWindowRecord[] {
  const store = createSqliteHistoryStore(":memory:");
  try {
    for (const batch of batches) store.importWindows(batch);
    return store.exportWindows();
  } finally {
    store.close();
  }
}

describe("tokens history", () => {
  test("parseWindowDurationMs_handles_5h_weekly_custom_and_unknown", () => {
    expect(parseWindowDurationMs("5h")).toBe(FIVE_HOURS_MS);
    expect(parseWindowDurationMs("weekly")).toBe(SEVEN_DAYS_MS);
    expect(parseWindowDurationMs("2h")).toBe(2 * 60 * 60 * 1000);
    expect(parseWindowDurationMs("14d")).toBe(14 * 24 * 60 * 60 * 1000);
    expect(parseWindowDurationMs("30m")).toBe(30 * 60 * 1000);
    expect(parseWindowDurationMs("quota")).toBeNull();
    expect(parseWindowDurationMs("")).toBeNull();
    expect(clusterToleranceMs(FIVE_HOURS_MS)).toBe(5 * 60 * 1000);
    expect(clusterToleranceMs(SEVEN_DAYS_MS)).toBe(60 * 60 * 1000);
  });

  test("computeWindowProgress_computes_bins_clamps_small_skew_and_rejects_expired_or_anomalous", () => {
    const resetMs = Date.parse("2026-12-30T05:00:00Z");
    const bucket = makeBucket({ resetAt: new Date(resetMs).toISOString() });

    // Halfway through 5h window
    const half = computeWindowProgress(bucket, resetMs - FIVE_HOURS_MS / 2);
    expect(half).toEqual({
      durationMs: FIVE_HOURS_MS,
      windowStartMs: resetMs - FIVE_HOURS_MS,
      resetAtMs: resetMs,
      elapsedFraction: 0.5,
      elapsedPercent: 50,
      progressBin: 10,
    });

    // 1 second before reset -> bin 19
    const nearEnd = computeWindowProgress(bucket, resetMs - 1_000);
    expect(nearEnd?.progressBin).toBe(19);
    expect(nearEnd?.elapsedPercent).toBe(100);

    // Minor future clock skew (30s past duration) -> clamps to bin 0
    const minorSkew = computeWindowProgress(bucket, resetMs - FIVE_HOURS_MS - 30_000);
    expect(minorSkew?.elapsedPercent).toBe(0);
    expect(minorSkew?.progressBin).toBe(0);

    // Expired, anomalous future skew, null, invalid
    expect(computeWindowProgress(bucket, resetMs + 1_000)).toBeNull();
    expect(computeWindowProgress(bucket, resetMs - FIVE_HOURS_MS - 120_000)).toBeNull();
    expect(computeWindowProgress(makeBucket({ resetAt: null }), resetMs - 10_000)).toBeNull();
    expect(computeWindowProgress(makeBucket({ resetAt: "invalid" }), resetMs - 10_000)).toBeNull();
  });

  test("computePaceComparison_uses_linear_pace_under_3_samples_and_median_at_3_plus", () => {
    const resetMs = Date.parse("2026-12-30T05:00:00Z");
    const nowMs = resetMs - FIVE_HOURS_MS / 2; // 50% elapsed

    // 0 samples -> linear pace
    const cold0 = computePaceComparison(makeBucket({ remainingPercent: 70 }), nowMs, []);
    expect(cold0).toEqual({
      elapsedPercent: 50,
      progressBin: 10,
      currentUsedPercent: 30,
      baselineKind: "pace",
      baselinePercent: 50,
      deltaPercent: -20,
      signal: "under",
      sampleCount: 0,
      historicalMin: null,
      historicalP25: null,
      historicalMedian: null,
      historicalP75: null,
      historicalMax: null,
      historicalMean: null,
    });

    // 2 samples -> still linear pace, but quartiles and mean populated
    const cold2 = computePaceComparison(makeBucket({ remainingPercent: 70 }), nowMs, [60, 80]);
    expect(cold2).toEqual({
      elapsedPercent: 50,
      progressBin: 10,
      currentUsedPercent: 30,
      baselineKind: "pace",
      baselinePercent: 50,
      deltaPercent: -20,
      signal: "under",
      sampleCount: 2,
      historicalMin: 60,
      historicalP25: 65,
      historicalMedian: 70,
      historicalP75: 75,
      historicalMax: 80,
      historicalMean: 70,
    });

    // 4 samples -> switches to median & quartile signals
    const hist = computePaceComparison(makeBucket({ remainingPercent: 50 }), nowMs, [60, 70, 70, 90]);
    expect(hist).toEqual({
      elapsedPercent: 50,
      progressBin: 10,
      currentUsedPercent: 50,
      baselineKind: "median",
      baselinePercent: 70,
      deltaPercent: -20,
      signal: "under",
      sampleCount: 4,
      historicalMin: 60,
      historicalP25: 68,
      historicalMedian: 70,
      historicalP75: 75,
      historicalMax: 90,
      historicalMean: 73,
    });

    // Neutral threshold ±5% (cold start)
    expect(computePaceComparison(makeBucket({ remainingPercent: 55 }), nowMs, [])?.signal).toBe("on-pace");
    expect(computePaceComparison(makeBucket({ remainingPercent: 50 }), nowMs, [])?.signal).toBe("on-pace");
    expect(computePaceComparison(makeBucket({ remainingPercent: 45 }), nowMs, [])?.signal).toBe("on-pace");
    expect(computePaceComparison(makeBucket({ remainingPercent: 44 }), nowMs, [])?.signal).toBe("over");
    expect(computePaceComparison(makeBucket({ remainingPercent: 56 }), nowMs, [])?.signal).toBe("under");
  });

  test("computePaceComparison_computes_quartiles_and_uses_p25_p75_signals_at_3_plus_samples", () => {
    const resetMs = Date.parse("2026-12-30T05:00:00Z");
    const nowMs = resetMs - FIVE_HOURS_MS / 2;

    const single = computePaceComparison(makeBucket({ remainingPercent: 70 }), nowMs, [60]);
    expect(single?.historicalMin).toBe(60);
    expect(single?.historicalP25).toBe(60);
    expect(single?.historicalMedian).toBe(60);
    expect(single?.historicalP75).toBe(60);
    expect(single?.historicalMax).toBe(60);
    expect(single?.baselineKind).toBe("pace");

    // 9 skewed samples matching real Codex distribution
    const samples9 = [6, 30, 57, 65, 74, 88, 100, 100, 100];
    const underP25 = computePaceComparison(makeBucket({ remainingPercent: 50 }), nowMs, samples9);
    expect(underP25?.historicalMin).toBe(6);
    expect(underP25?.historicalP25).toBe(57);
    expect(underP25?.historicalMedian).toBe(74);
    expect(underP25?.historicalP75).toBe(100);
    expect(underP25?.historicalMax).toBe(100);
    expect(underP25?.signal).toBe("under");

    const insideIqr = computePaceComparison(makeBucket({ remainingPercent: 40 }), nowMs, samples9);
    expect(insideIqr?.signal).toBe("on-pace");

    // 4 samples: p25=48, med=55, p75=63
    const samples4 = [40, 50, 60, 70];
    expect(computePaceComparison(makeBucket({ remainingPercent: 26 }), nowMs, samples4)?.signal).toBe("over"); // used 74 > 63
    expect(computePaceComparison(makeBucket({ remainingPercent: 45 }), nowMs, samples4)?.signal).toBe("on-pace"); // used 55
    expect(computePaceComparison(makeBucket({ remainingPercent: 55 }), nowMs, samples4)?.signal).toBe("under"); // used 45 < 48
  });

  test("sqliteHistoryStore_clusters_jittered_resets_deduplicates_bins_and_excludes_current_and_idle_windows", () => {
    const store = createSqliteHistoryStore(":memory:");
    try {
      const day1Reset = Date.parse("2026-12-26T05:00:00Z");
      const day2Reset = Date.parse("2026-12-27T05:00:00Z");
      const day3Reset = Date.parse("2026-12-28T05:00:00Z");
      const idleReset = Date.parse("2026-12-29T05:00:00Z");
      const currentReset = Date.parse("2026-12-30T05:00:00Z");

      // Window 1 polled twice in bin 10 with +2m resetAt jitter -> deduplicates to single sample (60% used)
      store.recordLiveSnapshot(
        makeSnapshot([makeBucket({ remainingPercent: 50, resetAt: new Date(day1Reset).toISOString() })]),
        day1Reset - FIVE_HOURS_MS / 2,
      );
      store.recordLiveSnapshot(
        makeSnapshot([makeBucket({ remainingPercent: 40, resetAt: new Date(day1Reset + 2 * 60_000).toISOString() })]),
        day1Reset - FIVE_HOURS_MS / 2 + 60_000,
      );

      // Window 2 -> 70% used at bin 10
      store.recordLiveSnapshot(
        makeSnapshot([makeBucket({ remainingPercent: 30, resetAt: new Date(day2Reset).toISOString() })]),
        day2Reset - FIVE_HOURS_MS / 2,
      );

      // Window 3 -> 80% used at bin 10
      store.recordLiveSnapshot(
        makeSnapshot([makeBucket({ remainingPercent: 20, resetAt: new Date(day3Reset).toISOString() })]),
        day3Reset - FIVE_HOURS_MS / 2,
      );

      // Rolling idle 0% used window -> must be ignored
      store.recordLiveSnapshot(
        makeSnapshot([makeBucket({ remainingPercent: 100, resetAt: new Date(idleReset).toISOString() })]),
        idleReset - FIVE_HOURS_MS / 2,
      );

      // Non-live snapshots -> must be ignored
      store.recordLiveSnapshot(
        makeSnapshot([makeBucket({ remainingPercent: 5, resetAt: new Date(idleReset + FIVE_HOURS_MS).toISOString() })], {
          status: "cached",
          source: "local-cache",
        }),
        idleReset + FIVE_HOURS_MS / 2,
      );
      store.recordLiveSnapshot(
        makeSnapshot([makeBucket({ remainingPercent: 5, resetAt: new Date(idleReset + 2 * FIVE_HOURS_MS).toISOString() })], {
          status: "stale",
          source: "live",
        }),
        idleReset + FIVE_HOURS_MS + FIVE_HOURS_MS / 2,
      );

      // Current active window at 50% elapsed, 50% used (remaining 50%)
      const currentBucket = makeBucket({
        remainingPercent: 50,
        resetAt: new Date(currentReset).toISOString(),
      });
      const currentNow = currentReset - FIVE_HOURS_MS / 2;
      store.recordLiveSnapshot(makeSnapshot([currentBucket]), currentNow);

      // Querying paces for the current window must exclude itself and idle/non-live windows
      const paces = store.computePaces("claude", [currentBucket], currentNow);
      expect(paces.five_hour).toEqual({
        elapsedPercent: 50,
        progressBin: 10,
        currentUsedPercent: 50,
        baselineKind: "median",
        baselinePercent: 70,
        deltaPercent: -20,
        signal: "under",
        sampleCount: 3,
        historicalMin: 60,
        historicalP25: 65,
        historicalMedian: 70,
        historicalP75: 75,
        historicalMax: 80,
        historicalMean: 70,
      });
    } finally {
      store.close();
    }
  });

  test("resolveHistoryDbPath_prefers_env_override_then_xdg_state_home_then_default", () => {
    expect(
      resolveHistoryDbPath({ TOKENS_HISTORY_DB: "/tmp/custom.sqlite", XDG_STATE_HOME: "/x" }, "/home/u"),
    ).toBe("/tmp/custom.sqlite");
    expect(resolveHistoryDbPath({ XDG_STATE_HOME: "/var/state" }, "/home/u")).toBe(
      "/var/state/tokens/history.sqlite",
    );
    expect(resolveHistoryDbPath({}, "/home/u")).toBe("/home/u/.local/state/tokens/history.sqlite");
  });

  test("runRecordBatch_surfaces_sqlite_write_errors_and_fails_when_only_cached_fallbacks_return", async () => {
    const agyHarness: HarnessConfig = {
      name: "agy",
      command: "agy",
      modelFlag: "--model",
      models: [{ name: "gemini-4-neon-high" }],
    };
    const claudeHarness: HarnessConfig = {
      name: "claude",
      command: "claude",
      modelFlag: "--model",
      models: [{ name: "opus" }],
    };

    const nowMs = Date.parse("2026-12-30T02:30:00Z");
    const liveAgyCtx: CollectorContext = {
      runner: {
        async run() {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: "SUCCESS",
              command: {
                name: "usage",
                data: {
                  groups: [
                    {
                      name: "Gemini Models",
                      buckets: [
                        {
                          id: "gemini-5h",
                          name: "5h",
                          window: "5h",
                          remaining_fraction: 0.6,
                          reset_time: "2026-12-30T05:00:00Z",
                        },
                      ],
                    },
                  ],
                },
              },
            }),
            stderr: "",
          };
        },
      },
      http: { async get() { return { status: 500, ok: false, body: "boom" }; } },
      claudeCredentials: { async read() { return null; } },
      fs: {
        async readText() { return null; },
        async listFiles() { return []; },
      },
      which: cmd => `/usr/bin/${cmd}`,
      claudeConfigDir: "/tmp/none",
      codexHome: "/tmp/none",
      now: () => nowMs,
      dayBounds: () => ({ startMs: nowMs - 3_600_000, endMs: nowMs + 3_600_000 }),
    };

    // Write failure must NOT be swallowed by Promise.allSettled
    const throwingStore: HistoryStore = {
      recordLiveSnapshot() {
        throw new Error("SQLITE_READONLY: attempt to write a readonly database");
      },
      recordWindowBins() { return 0; },
      exportWindows() { return []; },
      importWindows() { return 0; },
      getHistoricalBinUsedPercents() { return []; },
      computePaces() { return {}; },
      claimCheck() { return true; },
      recordCheck() {},
      close() {},
    };
    const writeErrResult = await runRecordBatch([agyHarness], liveAgyCtx, throwingStore);
    expect(writeErrResult.exitCode).toBe(1);
    expect(writeErrResult.writeErrors.some(e => e.includes("SQLITE_READONLY"))).toBe(true);

    // Cached-only fallback (e.g., Claude missing credentials with local tokens) must NOT count as recording success
    const claudeCachedCtx: CollectorContext = {
      ...liveAgyCtx,
      fs: {
        async listFiles(dir) {
          return dir.includes("projects") ? [{ path: `${dir}/s.jsonl`, mtimeMs: nowMs }] : [];
        },
        async readText() {
          return JSON.stringify({
            type: "assistant",
            timestamp: new Date(nowMs).toISOString(),
            message: { id: "m1", model: "opus", usage: { input_tokens: 10, output_tokens: 20 } },
          });
        },
      },
    };
    const memStore = createSqliteHistoryStore(":memory:");
    try {
      const cachedResult = await runRecordBatch([claudeHarness], claudeCachedCtx, memStore);
      expect(cachedResult.exitCode).toBe(1);
    } finally {
      memStore.close();
    }
  });

  test("sqliteHistoryStore_uses_immediate_transaction_to_avoid_deferred_upgrade_busy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tokens-hist-"));
    const dbPath = join(dir, "history.sqlite");
    const store = createSqliteHistoryStore(dbPath);
    try {
      const resetMs = Date.parse("2026-12-30T05:00:00Z");
      const nowMs = resetMs - FIVE_HOURS_MS / 2;
      store.recordLiveSnapshot(
        makeSnapshot([makeBucket({ remainingPercent: 60, resetAt: new Date(resetMs).toISOString() })]),
        nowMs,
      );

      // Spawn a child writer holding BEGIN IMMEDIATE for 150ms while parent calls recordLiveSnapshot.
      // With deferred BEGIN, reading under WAL then upgrading to write while another writer holds
      // the lock immediately throws SQLITE_BUSY (ignoring busy_timeout); with BEGIN IMMEDIATE,
      // SQLite honors busy_timeout=3000 and succeeds once the lock releases.
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { Database } from "bun:sqlite";
           const d = new Database(${JSON.stringify(dbPath)});
           d.exec("PRAGMA busy_timeout = 3000;");
           d.exec("BEGIN IMMEDIATE;");
           d.exec("UPDATE quota_windows SET last_seen_ms = last_seen_ms + 1;");
           console.log("LOCKED");
           await Bun.sleep(150);
           d.exec("COMMIT;");
           d.close();`,
        ],
        { stdout: "pipe" },
      );

      const reader = child.stdout.getReader();
      await reader.read();
      reader.releaseLock();

      expect(() =>
        store.recordLiveSnapshot(
          makeSnapshot([makeBucket({ remainingPercent: 55, resetAt: new Date(resetMs).toISOString() })]),
          nowMs + 10_000,
        ),
      ).not.toThrow();
      const code = await child.exited;
      expect(code).toBe(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("backfillCodexSessions_imports_completed_windows_with_carry_forward_keeps_active_observed_only_and_is_idempotent", async () => {
    const nowMs = Date.parse("2026-12-30T02:30:00Z");
    const w1Reset = Date.parse("2026-12-26T05:00:00Z"); // completed, stopped at bin 4 with 46%
    const w2Reset = Date.parse("2026-12-27T05:00:00Z"); // completed, hit 80% at bin 10
    const w3Reset = Date.parse("2026-12-28T05:00:00Z"); // completed, hit 100% at bin 10
    const idleReset = Date.parse("2026-12-29T05:00:00Z"); // completed, 0% used -> skip
    const activeReset = Date.parse("2026-12-30T05:00:00Z"); // active (> nowMs), observed only at bin 2

    const event = (tsMs: number, usedPercent: number, resetMs: number) =>
      JSON.stringify({
        timestamp: new Date(tsMs).toISOString(),
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: {
              used_percent: usedPercent,
              window_minutes: 300,
              resets_at: Math.floor(resetMs / 1000),
            },
          },
        },
      });

    const files: Record<string, string> = {
      "/codex/sessions/2026/12/26/a.jsonl": [
        // Window 1: observed at bin 4 (22% elapsed) with 46% used -> completed, should carry forward to bin 10!
        event(w1Reset - FIVE_HOURS_MS * 0.78, 46, w1Reset),
        // Window 2: observed at bin 10 with 80% used
        event(w2Reset - FIVE_HOURS_MS * 0.5, 80, w2Reset),
      ].join("\n"),
      "/codex/sessions/2026/12/28/b.jsonl": [
        // Window 3: observed at bin 10 with 100% used
        event(w3Reset - FIVE_HOURS_MS * 0.5, 100, w3Reset),
        // Idle 0% window: must not be recorded
        event(idleReset - FIVE_HOURS_MS * 0.5, 0, idleReset),
        // Active window (> nowMs): observed at bin 2 (12% elapsed) with 30% -> must NOT carry forward to bin 10
        event(activeReset - FIVE_HOURS_MS * 0.88, 30, activeReset),
      ].join("\n"),
    };

    const fakeFs: FileSystem = {
      async readText(path) {
        return files[path] ?? null;
      },
      async listFiles(dir, suffix): Promise<FileEntry[]> {
        return Object.keys(files)
          .filter(p => p.startsWith(dir) && p.endsWith(suffix))
          .map(p => ({ path: p, mtimeMs: nowMs }));
      },
    };

    const store = createSqliteHistoryStore(":memory:");
    try {
      const first = await backfillCodexSessions({
        fs: fakeFs,
        codexHome: "/codex",
        store,
        nowMs,
      });
      expect(first.scannedFiles).toBe(2);
      expect(first.windowsRecorded).toBe(4); // w1, w2, w3, active (idle skipped)

      // Querying at bin 10 for a future/different window sees w1 (carried forward 46%), w2 (80%), w3 (100%)
      // and does NOT see active window (no carry-forward for active windows) or idle window.
      const probeReset = Date.parse("2026-12-31T05:00:00Z");
      const probeBucket = makeBucket({
        id: "codex:primary",
        group: "codex",
        label: "5h",
        window: "5h",
        remainingPercent: 50,
        resetAt: new Date(probeReset).toISOString(),
      });
      const paceBin10 = store.computePaces("codex", [probeBucket], probeReset - FIVE_HOURS_MS * 0.5);
      expect(paceBin10["codex:primary"]?.sampleCount).toBe(3);
      expect(paceBin10["codex:primary"]?.historicalMin).toBe(46);
      expect(paceBin10["codex:primary"]?.historicalMedian).toBe(80);
      expect(paceBin10["codex:primary"]?.historicalMax).toBe(100);

      // Querying at bin 2 sees active window (30%) as well
      const paceBin2 = store.computePaces("codex", [probeBucket], probeReset - FIVE_HOURS_MS * 0.88);
      expect(paceBin2["codex:primary"]?.sampleCount).toBe(1);
      expect(paceBin2["codex:primary"]?.historicalMedian).toBe(30);

      // Idempotent second run
      await backfillCodexSessions({
        fs: fakeFs,
        codexHome: "/codex",
        store,
        nowMs,
      });
      const paceAfterSecond = store.computePaces("codex", [probeBucket], probeReset - FIVE_HOURS_MS * 0.5);
      expect(paceAfterSecond["codex:primary"]?.sampleCount).toBe(3);
      expect(paceAfterSecond["codex:primary"]?.historicalMedian).toBe(80);
    } finally {
      store.close();
    }
  });

  test("backfillCodexSessions_preserves_newer_live_samples_in_both_observed_and_carried_forward_bins", async () => {
    const nowMs = Date.parse("2026-12-30T02:30:00Z");
    const w1Reset = Date.parse("2026-12-26T05:00:00Z");
    const store = createSqliteHistoryStore(":memory:");
    try {
      // Pre-existing live samples recorded while tokens was open:
      // - bin 4 at a NEWER timestamp than the session log (62% used)
      // - bin 10 (post-lastBin of the local session, e.g. from web/other host) with 78% used!
      const bin4LiveAt = w1Reset - FIVE_HOURS_MS * 0.76; // slightly later inside bin 4
      const bin10LiveAt = w1Reset - FIVE_HOURS_MS * 0.5;
      store.recordLiveSnapshot(
        makeSnapshot(
          [
            makeBucket({
              id: "codex:primary",
              group: "codex",
              label: "5h",
              window: "5h",
              remainingPercent: 38, // 62% used
              resetAt: new Date(w1Reset).toISOString(),
            }),
          ],
          { name: "codex", command: "codex" },
        ),
        bin4LiveAt,
      );
      store.recordLiveSnapshot(
        makeSnapshot(
          [
            makeBucket({
              id: "codex:primary",
              group: "codex",
              label: "5h",
              window: "5h",
              remainingPercent: 22, // 78% used
              resetAt: new Date(w1Reset).toISOString(),
            }),
          ],
          { name: "codex", command: "codex" },
        ),
        bin10LiveAt,
      );

      // Local session only has an earlier bin 4 event (46% used) and stops there.
      const bin4OlderAt = w1Reset - FIVE_HOURS_MS * 0.79;
      const fakeFs: FileSystem = {
        async readText() {
          return JSON.stringify({
            timestamp: new Date(bin4OlderAt).toISOString(),
            type: "event_msg",
            payload: {
              type: "token_count",
              rate_limits: {
                limit_id: "codex",
                primary: {
                  used_percent: 46,
                  window_minutes: 300,
                  resets_at: Math.floor(w1Reset / 1000),
                },
              },
            },
          });
        },
        async listFiles(): Promise<FileEntry[]> {
          return [{ path: "/codex/sessions/2026/12/26/a.jsonl", mtimeMs: bin4OlderAt }];
        },
      };

      await backfillCodexSessions({ fs: fakeFs, codexHome: "/codex", store, nowMs });

      const probeReset = Date.parse("2026-12-31T05:00:00Z");
      const probeBucket = makeBucket({
        id: "codex:primary",
        group: "codex",
        label: "5h",
        window: "5h",
        remainingPercent: 50,
        resetAt: new Date(probeReset).toISOString(),
      });

      // Bin 4 MUST keep the newer 62% live sample (not regressed to 46%)
      const bin4Pace = store.computePaces("codex", [probeBucket], probeReset - FIVE_HOURS_MS * 0.78);
      expect(bin4Pace["codex:primary"]?.historicalMedian).toBe(62);

      // Bin 10 MUST keep the real 78% live sample (not overwritten by synthetic 46% carry-forward)
      const bin10Pace = store.computePaces("codex", [probeBucket], probeReset - FIVE_HOURS_MS * 0.5);
      expect(bin10Pace["codex:primary"]?.historicalMedian).toBe(78);

      // Bin 12 (never observed) carries the newest earlier reading, the 78% live sample, not the older 46%
      const bin12Pace = store.computePaces("codex", [probeBucket], probeReset - FIVE_HOURS_MS * 0.38);
      expect(bin12Pace["codex:primary"]?.historicalMedian).toBe(78);
    } finally {
      store.close();
    }
  });

  test("sqliteHistoryStore_excludes_weekly_windows_from_5h_baseline_under_same_bucket_id", () => {
    const store = createSqliteHistoryStore(":memory:");
    try {
      const everyBin = (used: number, at: number) =>
        Array.from({ length: 20 }, (_, bin) => [bin, used, at] as const);
      const weekly = [1, 2, 3].map(week => {
        const resetAtMs = CODEX_RESET_MS - week * SEVEN_DAYS_MS;
        return makeWindow(everyBin(90, resetAtMs - 1), {
          windowKind: "weekly",
          durationMs: SEVEN_DAYS_MS,
          resetAtMs,
        });
      });
      store.importWindows([...weekly, makeWindow(everyBin(40, CODEX_RESET_MS - 1))]);

      const probeReset = CODEX_RESET_MS + 10 * FIVE_HOURS_MS;
      const bucket = makeBucket({ id: "codex:primary", resetAt: new Date(probeReset).toISOString() });
      const progress = computeWindowProgress(bucket, probeReset - FIVE_HOURS_MS / 2)!;
      expect(store.getHistoricalBinUsedPercents("codex", bucket, progress)).toEqual([40]);
    } finally {
      store.close();
    }
  });

  test("sqliteHistoryStore_keeps_5h_and_weekly_windows_with_same_reset_separate", () => {
    const at = CODEX_RESET_MS - 60_000;
    const exported = importInto([
      makeWindow([[19, 40, at]]),
      makeWindow([[19, 90, at]], { windowKind: "weekly", durationMs: SEVEN_DAYS_MS }),
    ]);
    expect(exported.map(w => [w.windowKind, w.bins.get(19)?.usedPercent])).toEqual([
      ["5h", 40],
      ["weekly", 90],
    ]);
  });

  test("importWindows_keeps_newest_reading_regardless_of_order", () => {
    const t5 = CODEX_RESET_MS - FIVE_HOURS_MS * 0.74;
    const t10 = CODEX_RESET_MS - FIVE_HOURS_MS * 0.49;
    const a = [makeWindow([[5, 34, t5], [10, 34, t5]])]; // bin 10 carried forward from t5
    const b = [makeWindow([[10, 100, t10]])];
    const expected = [makeWindow([[5, 34, t5], [10, 100, t10]])];
    expect(importInto(a, b)).toEqual(expected);
    expect(importInto(b, a)).toEqual(expected);
  });

  test("importWindows_replaces_carried_forward_readings_that_an_earlier_bin_supersedes", () => {
    const at = (bin: number) => CODEX_RESET_MS - FIVE_HOURS_MS * (1 - (bin + 0.5) / 20);
    const bins = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    // Machine A stopped at bin 5. Machine B carried on, but was only seen at bins 8 and 12.
    const a = [makeWindow(bins(5, 19).map(bin => [bin, 34, at(5)] as const))];
    const b = [makeWindow([[8, 50, at(8)], ...bins(12, 19).map(bin => [bin, 70, at(12)] as const)])];
    const expected = [
      makeWindow([
        ...bins(5, 7).map(bin => [bin, 34, at(5)] as const),
        ...bins(8, 11).map(bin => [bin, 50, at(8)] as const),
        ...bins(12, 19).map(bin => [bin, 70, at(12)] as const),
      ]),
    ];
    expect(importInto(a, b)).toEqual(expected);
    expect(importInto(b, a)).toEqual(expected);
  });

  test("importWindows_keeps_higher_percentage_when_timestamps_tie", () => {
    const at = CODEX_RESET_MS - FIVE_HOURS_MS * 0.49;
    const low = [makeWindow([[10, 40, at]])];
    const high = [makeWindow([[10, 60, at]])];
    expect(importInto(low, high)).toEqual(high);
    expect(importInto(high, low)).toEqual(high);
  });

  test("importWindows_is_idempotent_and_round_trips_export", () => {
    const at = CODEX_RESET_MS - FIVE_HOURS_MS * 0.49;
    const source = importInto([
      makeWindow([[10, 60, at], [11, 70, at + 1]]),
      makeWindow([[3, 20, at]], { harness: "claude", bucketId: "five_hour" }),
    ]);
    expect(source).toHaveLength(2);
    expect(importInto(source, source)).toEqual(source);
  });

  test("importWindows_rolls_back_every_record_when_one_write_fails", () => {
    const store = createSqliteHistoryStore(":memory:");
    try {
      const at = CODEX_RESET_MS - 60_000;
      expect(() =>
        store.importWindows([
          makeWindow([[19, 40, at]]),
          makeWindow([[19, 40, at]], { harness: null as unknown as string }),
        ]),
      ).toThrow();
      expect(store.exportWindows()).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("sqliteHistoryStore_claimCheck_enforces_freshness_window_rate_limit_backoff_and_ignores_older_updates", () => {
    const store = createSqliteHistoryStore(":memory:");
    try {
      expect(store.claimCheck("claude", 1_000, 900_000)).toBe(true);
      expect(store.claimCheck("claude", 1_000 + 899_999, 900_000)).toBe(false);
      expect(store.claimCheck("agy", 1_500, 900_000)).toBe(true);
      expect(store.claimCheck("claude", 901_000, 900_000)).toBe(true);

      // Rate-limit backoff longer than cooldown (30m backoff vs 15m cooldown)
      const retryUntil = 901_000 + 1_800_000;
      store.recordCheck("claude", 901_000, retryUntil);
      // Out-of-order older update must not clobber newer checked_at_ms or active retry_at_ms
      store.recordCheck("claude", 500_000, null);
      expect(store.claimCheck("claude", 901_000 + 960_000, 900_000)).toBe(false);
      // Once retry_at_ms passes, claim succeeds and clears backoff
      expect(store.claimCheck("claude", retryUntil, 900_000)).toBe(true);
      // Check timestamps are local state and must not leak into exportWindows()
      expect(store.exportWindows()).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("sqliteHistoryStore_recordCheck_preserves_retry_when_omitted_and_clears_when_null_at_newer_time", () => {
    const store = createSqliteHistoryStore(":memory:");
    try {
      const start = 901_000;
      const retryUntil = start + 1_800_000; // 30m backoff
      store.recordCheck("claude", start, retryUntil);

      // Omitting retryAtMs (e.g. dashboard onStart) stamps checked_at_ms without wiping retry_at_ms
      store.recordCheck("claude", start + 30_000);
      expect(store.claimCheck("claude", start + 30_000 + 900_000, 900_000)).toBe(false);

      // Passing retryAtMs = null at a newer timestamp clears the active backoff
      store.recordCheck("claude", start + 60_000, null);
      expect(store.claimCheck("claude", start + 60_000 + 900_000, 900_000)).toBe(true);
    } finally {
      store.close();
    }
  });

  test("isTrackableHarness_rejects_missing_and_unsupported_harnesses", () => {
    const claude: HarnessConfig = { name: "claude", command: "claude", modelFlag: "--model", models: [{ name: "opus" }] };
    const pi: HarnessConfig = { name: "pi", command: "pi", modelFlag: "--model", models: [{ name: "m" }] };
    expect(isTrackableHarness(claude, () => "/usr/bin/claude")).toBe(true);
    expect(isTrackableHarness(claude, () => null)).toBe(false);
    expect(isTrackableHarness(pi, () => "/usr/bin/pi")).toBe(false);
  });

  test("runRecordBatch_with_ifOlderThanSeconds_skips_fresh_0_percent_and_rate_limited_harnesses_with_exit_0", async () => {
    const agyHarness: HarnessConfig = {
      name: "agy",
      command: "agy",
      modelFlag: "--model",
      models: [{ name: "gemini-4-neon-high" }],
    };
    const claudeHarness: HarnessConfig = {
      name: "claude",
      command: "claude",
      modelFlag: "--model",
      models: [{ name: "opus" }],
    };

    const t0 = Date.parse("2026-12-30T02:30:00Z");
    let nowMs = t0;
    let agyRuns = 0;
    let claudeHttpGets = 0;

    const ctx: CollectorContext = {
      runner: {
        async run() {
          agyRuns++;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: "SUCCESS",
              command: {
                name: "usage",
                data: {
                  groups: [
                    {
                      name: "Gemini Models",
                      buckets: [
                        {
                          id: "gemini-5h",
                          name: "5h",
                          window: "5h",
                          remaining_fraction: 1.0,
                          reset_time: "2026-12-30T05:00:00Z",
                        },
                      ],
                    },
                  ],
                },
              },
            }),
            stderr: "",
          };
        },
      },
      http: {
        async get() {
          claudeHttpGets++;
          return { status: 429, ok: false, body: "rate limited", retryAfter: "1800" };
        },
      },
      claudeCredentials: {
        async read() {
          return { accessToken: "tok", expiresAtMs: t0 + 3_600_000, subscriptionType: "max" };
        },
      },
      fs: {
        async readText() { return null; },
        async listFiles() { return []; },
      },
      which: cmd => `/usr/bin/${cmd}`,
      claudeConfigDir: "/tmp/none",
      codexHome: "/tmp/none",
      now: () => nowMs,
      dayBounds: () => ({ startMs: t0 - 3_600_000, endMs: t0 + 3_600_000 }),
    };

    const store = createSqliteHistoryStore(":memory:");
    try {
      // First check at 0% usage: polls once, skips quota_windows insert, stamps quota_checks
      const first = await runRecordBatch([agyHarness], ctx, store, { ifOlderThanSeconds: 900 });
      expect(first.exitCode).toBe(0);
      expect(agyRuns).toBe(1);
      expect(store.exportWindows()).toEqual([]);

      // Second check 1m later with --if-older-than 900: skips without polling and exits 0
      nowMs = t0 + 60_000;
      const skipped = await runRecordBatch([agyHarness], ctx, store, { ifOlderThanSeconds: 900 });
      expect(skipped.exitCode).toBe(0);
      expect(agyRuns).toBe(1);
      expect(skipped.lines).toEqual(["agy\tskipped\tchecked recently"]);

      // Plain --record (no ifOlderThanSeconds) polls immediately and updates quota_checks
      const forced = await runRecordBatch([agyHarness], ctx, store);
      expect(forced.exitCode).toBe(0);
      expect(agyRuns).toBe(2);

      // Rate-limited Claude (HTTP 429, Retry-After: 1800s = 30m)
      nowMs = t0 + 120_000;
      const rateLimited = await runRecordBatch([claudeHarness], ctx, store, { ifOlderThanSeconds: 900 });
      expect(rateLimited.exitCode).toBe(1);
      expect(claudeHttpGets).toBe(1);

      // 16m later (> 15m cooldown, < 30m Retry-After): must still skip with exit 0
      nowMs = t0 + 120_000 + 960_000;
      const stillBackedOff = await runRecordBatch([claudeHarness], ctx, store, { ifOlderThanSeconds: 900 });
      expect(stillBackedOff.exitCode).toBe(0);
      expect(claudeHttpGets).toBe(1);
      expect(stillBackedOff.lines).toEqual(["claude\tskipped\tchecked recently"]);
    } finally {
      store.close();
    }

    // Read-only / throwing claimCheck surfaces writeErrors, exits 1, and does NOT poll
    let polledOnError = false;
    const throwingClaimStore: HistoryStore = {
      recordLiveSnapshot() {},
      recordWindowBins() { return 0; },
      exportWindows() { return []; },
      importWindows() { return 0; },
      getHistoricalBinUsedPercents() { return []; },
      computePaces() { return {}; },
      claimCheck() { throw new Error("SQLITE_READONLY"); },
      recordCheck() {},
      close() {},
    };
    const errRes = await runRecordBatch(
      [agyHarness],
      {
        ...ctx,
        runner: {
          async run() {
            polledOnError = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      },
      throwingClaimStore,
      { ifOlderThanSeconds: 900 },
    );
    expect(errRes.exitCode).toBe(1);
    expect(errRes.writeErrors.some(e => e.includes("SQLITE_READONLY"))).toBe(true);
    expect(polledOnError).toBe(false);
  });

  test("sqliteHistoryStore_claimCheck_serializes_concurrent_processes_via_begin_immediate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tokens-claim-"));
    const dbPath = join(dir, "history.sqlite");
    const store = createSqliteHistoryStore(dbPath);
    try {
      const t0 = Date.parse("2026-12-30T02:30:00Z");
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { Database } from "bun:sqlite";
           const d = new Database(${JSON.stringify(dbPath)});
           d.exec("PRAGMA busy_timeout = 3000;");
           d.exec("BEGIN IMMEDIATE;");
           d.query("INSERT INTO quota_checks (harness, checked_at_ms, retry_at_ms) VALUES (?1, ?2, NULL) ON CONFLICT(harness) DO UPDATE SET checked_at_ms = excluded.checked_at_ms, retry_at_ms = NULL").run("claude", ${t0});
           console.log("LOCKED");
           await Bun.sleep(150);
           d.exec("COMMIT;");
           d.close();`,
        ],
        { stdout: "pipe" },
      );

      const reader = child.stdout.getReader();
      await reader.read();
      reader.releaseLock();

      expect(store.claimCheck("claude", t0 + 50, 900_000)).toBe(false);
      expect(await child.exited).toBe(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
