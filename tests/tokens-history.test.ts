import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { HarnessConfig } from "../dot_config/agent-launcher/select";
import type { CollectorContext } from "../dot_config/tokens/collectors/registry";
import {
  MIN_HISTORICAL_SAMPLES,
  NEUTRAL_DELTA_THRESHOLD,
  clusterToleranceMs,
  computePaceComparison,
  computeWindowProgress,
  createSqliteHistoryStore,
  parseWindowDurationMs,
  resolveHistoryDbPath,
  runRecordBatch,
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

describe("tokens history", () => {
  test("parseWindowDurationMs_handles_5h_weekly_custom_and_unknown", () => {
    expect(MIN_HISTORICAL_SAMPLES).toBe(3);
    expect(NEUTRAL_DELTA_THRESHOLD).toBe(5);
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
      historicalMedian: null,
      historicalMean: null,
    });

    // 2 samples -> still linear pace, but historicalMedian and historicalMean populated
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
      historicalMedian: 70,
      historicalMean: 70,
    });

    // 4 samples -> switches to median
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
      historicalMedian: 70,
      historicalMean: 73,
    });

    // Neutral threshold ±5%
    expect(computePaceComparison(makeBucket({ remainingPercent: 55 }), nowMs, [])?.signal).toBe("on-pace"); // delta -5
    expect(computePaceComparison(makeBucket({ remainingPercent: 50 }), nowMs, [])?.signal).toBe("on-pace"); // delta 0
    expect(computePaceComparison(makeBucket({ remainingPercent: 45 }), nowMs, [])?.signal).toBe("on-pace"); // delta +5
    expect(computePaceComparison(makeBucket({ remainingPercent: 44 }), nowMs, [])?.signal).toBe("over"); // delta +6
    expect(computePaceComparison(makeBucket({ remainingPercent: 56 }), nowMs, [])?.signal).toBe("under"); // delta -6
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
        historicalMedian: 70,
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
      getHistoricalBinUsedPercents() { return []; },
      computePaces() { return {}; },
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
});
