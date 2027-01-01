import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HarnessConfig } from "../agent-launcher/select";
import { parseCodexRateLimits } from "./collectors/codex";
import { createRefreshCoordinator, resolveCollectorKind, type CollectorContext } from "./collectors/registry";
import type { FileSystem } from "./collectors/types";
import { sanitizeTerminalText, type HarnessSnapshot, type QuotaBucket } from "./model";

export const MIN_HISTORICAL_SAMPLES = 3;
export const NEUTRAL_DELTA_THRESHOLD = 5;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

export type PaceSignal = "under" | "on-pace" | "over";
export type PaceBaselineKind = "median" | "pace";

export interface WindowProgress {
  durationMs: number;
  windowStartMs: number;
  resetAtMs: number;
  elapsedFraction: number;
  elapsedPercent: number;
  progressBin: number;
}

export interface BucketPace {
  elapsedPercent: number;
  progressBin: number;
  currentUsedPercent: number;
  baselineKind: PaceBaselineKind;
  baselinePercent: number;
  deltaPercent: number;
  signal: PaceSignal;
  sampleCount: number;
  historicalMin: number | null;
  historicalP25: number | null;
  historicalMedian: number | null;
  historicalP75: number | null;
  historicalMax: number | null;
  historicalMean: number | null;
}

export interface BackfillBinSample {
  usedPercent: number;
  sampledAtMs: number;
}

export interface BackfillWindowRecord {
  harness: string;
  bucketId: string;
  windowKind: string;
  durationMs: number;
  resetAtMs: number;
  bins: ReadonlyMap<number, BackfillBinSample>;
}

export interface BackfillSummary {
  scannedFiles: number;
  windowsRecorded: number;
  samplesRecorded: number;
}

export interface HistoryStore {
  recordLiveSnapshot(snapshot: HarnessSnapshot, nowMs: number): void;
  recordWindowBins(record: BackfillWindowRecord): number;
  exportWindows(): BackfillWindowRecord[];
  /** Merges all records or none. Returns the number of windows written. */
  importWindows(records: readonly BackfillWindowRecord[]): number;
  getHistoricalBinUsedPercents(
    harness: string,
    bucket: QuotaBucket,
    progress: WindowProgress,
  ): number[];
  computePaces(
    harness: string,
    buckets: readonly QuotaBucket[],
    nowMs: number,
  ): Record<string, BucketPace>;
  /** Atomically claims a quota check if older than minAgeMs and not rate-limited. */
  claimCheck(harness: string, nowMs: number, minAgeMs: number): boolean;
  /**
   * Monotonically records a check timestamp.
   * Omit retryAtMs to preserve any active backoff; pass null to clear it at a newer timestamp.
   */
  recordCheck(harness: string, checkedAtMs: number, retryAtMs?: number | null): void;
  close(): void;
}

export function parseWindowDurationMs(window: string): number | null {
  const normalized = window.trim().toLowerCase();
  if (normalized === "5h") {
    return 5 * HOUR_MS;
  }
  if (normalized === "weekly") {
    return 7 * DAY_MS;
  }
  const match = /^([1-9]\d*)([mhd])$/.exec(normalized);
  if (!match) {
    return null;
  }
  const count = Number.parseInt(match[1]!, 10);
  const unit = match[2]!;
  if (unit === "m") return count * MINUTE_MS;
  if (unit === "h") return count * HOUR_MS;
  if (unit === "d") return count * DAY_MS;
  return null;
}

export function clusterToleranceMs(durationMs: number): number {
  return durationMs <= DAY_MS ? 5 * MINUTE_MS : HOUR_MS;
}

export function computeWindowProgress(bucket: QuotaBucket, nowMs: number): WindowProgress | null {
  if (bucket.resetAt === null || !Number.isFinite(nowMs)) {
    return null;
  }
  const durationMs = parseWindowDurationMs(bucket.window);
  if (durationMs === null) {
    return null;
  }
  const resetAtMs = Date.parse(bucket.resetAt);
  if (!Number.isFinite(resetAtMs)) {
    return null;
  }
  const remainingMs = resetAtMs - nowMs;
  if (remainingMs < 0 || remainingMs > durationMs + CLOCK_SKEW_TOLERANCE_MS) {
    return null;
  }

  const rawElapsed = 1 - remainingMs / durationMs;
  const elapsedFraction = Math.max(0, Math.min(1, rawElapsed));
  const elapsedPercent = Math.round(elapsedFraction * 100);
  const progressBin = Math.min(19, Math.floor(elapsedFraction * 20));

  return {
    durationMs,
    windowStartMs: resetAtMs - durationMs,
    resetAtMs,
    elapsedFraction,
    elapsedPercent,
    progressBin,
  };
}

function percentileRounded(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) {
    return Math.round(sorted[lo]!);
  }
  const frac = idx - lo;
  return Math.round(sorted[lo]! + (sorted[hi]! - sorted[lo]!) * frac);
}

function meanRounded(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return Math.round(sum / values.length);
}

export function linearPaceSignal(usedPercent: number, elapsedPercent: number): PaceSignal {
  const delta = usedPercent - elapsedPercent;
  if (delta < -NEUTRAL_DELTA_THRESHOLD) return "under";
  if (delta > NEUTRAL_DELTA_THRESHOLD) return "over";
  return "on-pace";
}

export function computePaceComparison(
  bucket: QuotaBucket,
  nowMs: number,
  historicalUsedPercents: readonly number[],
): BucketPace | null {
  const progress = computeWindowProgress(bucket, nowMs);
  if (progress === null) {
    return null;
  }

  const validSamples = historicalUsedPercents.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  const sampleCount = validSamples.length;
  const historicalMin = sampleCount > 0 ? Math.round(validSamples[0]!) : null;
  const historicalP25 = percentileRounded(validSamples, 0.25);
  const historicalMedian = percentileRounded(validSamples, 0.5);
  const historicalP75 = percentileRounded(validSamples, 0.75);
  const historicalMax = sampleCount > 0 ? Math.round(validSamples[sampleCount - 1]!) : null;
  const historicalMean = meanRounded(validSamples);

  const currentUsedPercent = Math.max(0, Math.min(100, Math.round(100 - bucket.remainingPercent)));
  const useHistorical =
    sampleCount >= MIN_HISTORICAL_SAMPLES &&
    historicalMedian !== null &&
    historicalP25 !== null &&
    historicalP75 !== null;
  const baselineKind: PaceBaselineKind = useHistorical ? "median" : "pace";
  const baselinePercent = useHistorical ? historicalMedian : progress.elapsedPercent;
  const deltaPercent = currentUsedPercent - baselinePercent;

  const signal: PaceSignal = useHistorical
    ? currentUsedPercent < historicalP25
      ? "under"
      : currentUsedPercent > historicalP75
        ? "over"
        : "on-pace"
    : linearPaceSignal(currentUsedPercent, progress.elapsedPercent);

  return {
    elapsedPercent: progress.elapsedPercent,
    progressBin: progress.progressBin,
    currentUsedPercent,
    baselineKind,
    baselinePercent,
    deltaPercent,
    signal,
    sampleCount,
    historicalMin,
    historicalP25,
    historicalMedian,
    historicalP75,
    historicalMax,
    historicalMean,
  };
}

export function resolveHistoryDbPath(
  env: Record<string, string | undefined>,
  homeDir: string,
): string {
  const override = env.TOKENS_HISTORY_DB?.trim();
  if (override) {
    return override;
  }
  const stateHome = env.XDG_STATE_HOME?.trim() || join(homeDir, ".local", "state");
  return join(stateHome, "tokens", "history.sqlite");
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS quota_windows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  harness TEXT NOT NULL,
  bucket_id TEXT NOT NULL,
  window_kind TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  window_start_ms INTEGER NOT NULL,
  reset_at_ms INTEGER NOT NULL,
  max_used_percent INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quota_windows_lookup
  ON quota_windows (harness, bucket_id, reset_at_ms);

CREATE TABLE IF NOT EXISTS quota_bin_samples (
  window_id INTEGER NOT NULL REFERENCES quota_windows(id) ON DELETE CASCADE,
  progress_bin INTEGER NOT NULL CHECK (progress_bin >= 0 AND progress_bin <= 19),
  used_percent INTEGER NOT NULL CHECK (used_percent >= 0 AND used_percent <= 100),
  sampled_at_ms INTEGER NOT NULL,
  PRIMARY KEY (window_id, progress_bin)
);

CREATE TABLE IF NOT EXISTS quota_checks (
  harness TEXT PRIMARY KEY,
  checked_at_ms INTEGER NOT NULL,
  retry_at_ms INTEGER
);
`;

export function createSqliteHistoryStore(dbPath: string): HistoryStore {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 3000;");
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec(SCHEMA_SQL);

  const findWindowStmt = db.query<
    { id: number; reset_at_ms: number; max_used_percent: number; last_seen_ms: number },
    [string, string, number, number, number]
  >(`
    SELECT id, reset_at_ms, max_used_percent, last_seen_ms
    FROM quota_windows
    WHERE harness = ?1
      AND bucket_id = ?2
      AND reset_at_ms BETWEEN ?3 AND ?4
      AND duration_ms = ?5
    ORDER BY ABS(reset_at_ms - ((?3 + ?4) / 2)) ASC
    LIMIT 1
  `);

  const insertWindowStmt = db.query<
    { id: number },
    [string, string, string, number, number, number, number, number]
  >(`
    INSERT INTO quota_windows (
      harness, bucket_id, window_kind, duration_ms, window_start_ms, reset_at_ms, max_used_percent, last_seen_ms
    )
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
    RETURNING id
  `);

  const updateWindowStmt = db.query<null, [number, number, number]>(`
    UPDATE quota_windows
    SET max_used_percent = MAX(max_used_percent, ?1),
        last_seen_ms = MAX(last_seen_ms, ?2)
    WHERE id = ?3
  `);

  const upsertSampleStmt = db.query<null, [number, number, number, number]>(`
    INSERT INTO quota_bin_samples (window_id, progress_bin, used_percent, sampled_at_ms)
    VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT(window_id, progress_bin) DO UPDATE SET
      used_percent = excluded.used_percent,
      sampled_at_ms = excluded.sampled_at_ms
  `);

  // Newest reading wins, so merging is idempotent and independent of order.
  const mergeSampleStmt = db.query<null, [number, number, number, number]>(`
    INSERT INTO quota_bin_samples (window_id, progress_bin, used_percent, sampled_at_ms)
    VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT(window_id, progress_bin) DO UPDATE SET
      used_percent = excluded.used_percent,
      sampled_at_ms = excluded.sampled_at_ms
    WHERE excluded.sampled_at_ms > quota_bin_samples.sampled_at_ms
       OR (excluded.sampled_at_ms = quota_bin_samples.sampled_at_ms
           AND excluded.used_percent > quota_bin_samples.used_percent)
  `);

  // Each machine carries its last reading forward to the end of a finished window.
  // Another machine may have read higher usage in between, which supersedes the rest.
  const supersedeCarriedStmt = db.query<null, [number]>(`
    UPDATE quota_bin_samples AS later
    SET (used_percent, sampled_at_ms) = (
      SELECT used_percent, sampled_at_ms
      FROM quota_bin_samples
      WHERE window_id = later.window_id AND progress_bin <= later.progress_bin
      ORDER BY sampled_at_ms DESC, used_percent DESC
      LIMIT 1
    )
    WHERE window_id = ?1
  `);

  const exportStmt = db.query<
    {
      id: number;
      harness: string;
      bucket_id: string;
      window_kind: string;
      duration_ms: number;
      reset_at_ms: number;
      progress_bin: number;
      used_percent: number;
      sampled_at_ms: number;
    },
    []
  >(`
    SELECT w.id, w.harness, w.bucket_id, w.window_kind, w.duration_ms, w.reset_at_ms,
           s.progress_bin, s.used_percent, s.sampled_at_ms
    FROM quota_windows w
    JOIN quota_bin_samples s ON s.window_id = w.id
    ORDER BY w.harness, w.bucket_id, w.duration_ms, w.reset_at_ms, w.id, s.progress_bin
  `);

  const queryHistoricalBinStmt = db.query<
    { used_percent: number },
    [string, string, number, number, number, number]
  >(`
    SELECT s.used_percent
    FROM quota_bin_samples s
    JOIN quota_windows w ON w.id = s.window_id
    WHERE w.harness = ?1
      AND w.bucket_id = ?2
      AND s.progress_bin = ?3
      AND w.max_used_percent > 0
      AND ABS(w.reset_at_ms - ?4) > ?5
      AND w.duration_ms = ?6
  `);

  const selectCheckStmt = db.query<
    { checked_at_ms: number; retry_at_ms: number | null },
    [string]
  >(`
    SELECT checked_at_ms, retry_at_ms
    FROM quota_checks
    WHERE harness = ?1
  `);

  const claimCheckUpsertStmt = db.query<null, [string, number]>(`
    INSERT INTO quota_checks (harness, checked_at_ms, retry_at_ms)
    VALUES (?1, ?2, NULL)
    ON CONFLICT(harness) DO UPDATE SET
      checked_at_ms = excluded.checked_at_ms,
      retry_at_ms = NULL
  `);

  const recordCheckStartedStmt = db.query<null, [string, number]>(`
    INSERT INTO quota_checks (harness, checked_at_ms, retry_at_ms)
    VALUES (?1, ?2, NULL)
    ON CONFLICT(harness) DO UPDATE SET
      checked_at_ms = MAX(quota_checks.checked_at_ms, excluded.checked_at_ms)
  `);

  const recordCheckStmt = db.query<null, [string, number, number | null]>(`
    INSERT INTO quota_checks (harness, checked_at_ms, retry_at_ms)
    VALUES (?1, ?2, ?3)
    ON CONFLICT(harness) DO UPDATE SET
      checked_at_ms = MAX(quota_checks.checked_at_ms, excluded.checked_at_ms),
      retry_at_ms = CASE
        WHEN excluded.retry_at_ms IS NOT NULL THEN
          CASE
            WHEN quota_checks.retry_at_ms IS NULL THEN excluded.retry_at_ms
            ELSE MAX(quota_checks.retry_at_ms, excluded.retry_at_ms)
          END
        WHEN excluded.checked_at_ms >= quota_checks.checked_at_ms THEN NULL
        ELSE quota_checks.retry_at_ms
      END
  `);

  const claimCheckTransaction = db.transaction(
    (harness: string, nowMs: number, minAgeMs: number): boolean => {
      const existing = selectCheckStmt.get(harness);
      if (existing) {
        if (existing.checked_at_ms + minAgeMs > nowMs) {
          return false;
        }
        if (existing.retry_at_ms !== null && existing.retry_at_ms > nowMs) {
          return false;
        }
      }
      claimCheckUpsertStmt.run(harness, nowMs);
      return true;
    },
  );

  const recordCheckTransaction = db.transaction(
    (harness: string, checkedAtMs: number, retryAtMs?: number | null): void => {
      if (retryAtMs === undefined) {
        recordCheckStartedStmt.run(harness, checkedAtMs);
      } else {
        recordCheckStmt.run(harness, checkedAtMs, retryAtMs);
      }
    },
  );

  const recordTransaction = db.transaction((snapshot: HarnessSnapshot, nowMs: number) => {
    for (const bucket of snapshot.buckets) {
      const progress = computeWindowProgress(bucket, nowMs);
      if (progress === null) continue;
      const usedPercent = Math.max(0, Math.min(100, Math.round(100 - bucket.remainingPercent)));
      const tolerance = clusterToleranceMs(progress.durationMs);
      const existing = findWindowStmt.get(
        snapshot.name,
        bucket.id,
        progress.resetAtMs - tolerance,
        progress.resetAtMs + tolerance,
        progress.durationMs,
      );

      let windowId: number;
      let progressBin = progress.progressBin;
      if (existing) {
        windowId = existing.id;
        updateWindowStmt.run(usedPercent, nowMs, windowId);
        const anchoredRemaining = existing.reset_at_ms - nowMs;
        if (anchoredRemaining >= 0 && anchoredRemaining <= progress.durationMs + CLOCK_SKEW_TOLERANCE_MS) {
          const anchoredElapsed = Math.max(0, Math.min(1, 1 - anchoredRemaining / progress.durationMs));
          progressBin = Math.min(19, Math.floor(anchoredElapsed * 20));
        }
      } else {
        if (usedPercent === 0) {
          continue;
        }
        const inserted = insertWindowStmt.get(
          snapshot.name,
          bucket.id,
          bucket.window,
          progress.durationMs,
          progress.windowStartMs,
          progress.resetAtMs,
          usedPercent,
          nowMs,
        );
        if (!inserted) continue;
        windowId = inserted.id;
      }

      upsertSampleStmt.run(windowId, progressBin, usedPercent, nowMs);
    }
  });

  const mergeWindow = (record: BackfillWindowRecord): number => {
    if (record.bins.size === 0) return 0;
    let maxUsed = 0;
    let lastSeen = 0;
    for (const sample of record.bins.values()) {
      const clamped = Math.max(0, Math.min(100, Math.round(sample.usedPercent)));
      if (clamped > maxUsed) maxUsed = clamped;
      if (sample.sampledAtMs > lastSeen) lastSeen = sample.sampledAtMs;
    }
    if (maxUsed <= 0) return 0;

    const tolerance = clusterToleranceMs(record.durationMs);
    const existing = findWindowStmt.get(
      record.harness,
      record.bucketId,
      record.resetAtMs - tolerance,
      record.resetAtMs + tolerance,
      record.durationMs,
    );

    let windowId: number;
    if (existing) {
      windowId = existing.id;
      updateWindowStmt.run(maxUsed, lastSeen, windowId);
    } else {
      const inserted = insertWindowStmt.get(
        record.harness,
        record.bucketId,
        record.windowKind,
        record.durationMs,
        record.resetAtMs - record.durationMs,
        record.resetAtMs,
        maxUsed,
        lastSeen,
      );
      if (!inserted) return 0;
      windowId = inserted.id;
    }

    let upserted = 0;
    for (const [bin, sample] of record.bins.entries()) {
      if (bin < 0 || bin > 19) continue;
      const clamped = Math.max(0, Math.min(100, Math.round(sample.usedPercent)));
      mergeSampleStmt.run(windowId, bin, clamped, sample.sampledAtMs);
      upserted++;
    }
    supersedeCarriedStmt.run(windowId);
    return upserted;
  };
  const recordWindowBinsTransaction = db.transaction(mergeWindow);
  const importWindowsTransaction = db.transaction(
    (records: readonly BackfillWindowRecord[]): number =>
      records.filter(record => mergeWindow(record) > 0).length,
  );

  return {
    recordLiveSnapshot(snapshot: HarnessSnapshot, nowMs: number): void {
      if (snapshot.status !== "live" || snapshot.source !== "live" || snapshot.buckets.length === 0) {
        return;
      }
      recordTransaction.immediate(snapshot, nowMs);
    },

    recordWindowBins(record: BackfillWindowRecord): number {
      return recordWindowBinsTransaction.immediate(record);
    },

    exportWindows(): BackfillWindowRecord[] {
      const windows = new Map<number, BackfillWindowRecord & { bins: Map<number, BackfillBinSample> }>();
      for (const row of exportStmt.all()) {
        let window = windows.get(row.id);
        if (!window) {
          window = {
            harness: row.harness,
            bucketId: row.bucket_id,
            windowKind: row.window_kind,
            durationMs: row.duration_ms,
            resetAtMs: row.reset_at_ms,
            bins: new Map(),
          };
          windows.set(row.id, window);
        }
        window.bins.set(row.progress_bin, {
          usedPercent: row.used_percent,
          sampledAtMs: row.sampled_at_ms,
        });
      }
      return [...windows.values()];
    },

    importWindows(records: readonly BackfillWindowRecord[]): number {
      return importWindowsTransaction.immediate(records);
    },

    getHistoricalBinUsedPercents(
      harness: string,
      bucket: QuotaBucket,
      progress: WindowProgress,
    ): number[] {
      const tolerance = clusterToleranceMs(progress.durationMs);
      const rows = queryHistoricalBinStmt.all(
        harness,
        bucket.id,
        progress.progressBin,
        progress.resetAtMs,
        tolerance,
        progress.durationMs,
      );
      return rows.map(row => row.used_percent);
    },

    computePaces(
      harness: string,
      buckets: readonly QuotaBucket[],
      nowMs: number,
    ): Record<string, BucketPace> {
      const result: Record<string, BucketPace> = {};
      for (const bucket of buckets) {
        const progress = computeWindowProgress(bucket, nowMs);
        if (progress === null) continue;
        const historical = this.getHistoricalBinUsedPercents(harness, bucket, progress);
        const pace = computePaceComparison(bucket, nowMs, historical);
        if (pace !== null) {
          result[bucket.id] = pace;
        }
      }
      return result;
    },

    claimCheck(harness: string, nowMs: number, minAgeMs: number): boolean {
      return claimCheckTransaction.immediate(harness, nowMs, minAgeMs);
    },

    recordCheck(harness: string, checkedAtMs: number, retryAtMs?: number | null): void {
      recordCheckTransaction.immediate(harness, checkedAtMs, retryAtMs);
    },

    close(): void {
      db.close();
    },
  };
}

export interface RecordBatchResult {
  lines: string[];
  writeErrors: string[];
  exitCode: number;
}

export function formatRecordSummary(snapshot: HarnessSnapshot): string {
  const primaryBuckets = snapshot.buckets.filter(b => b.primary !== false);
  const shown = primaryBuckets.length > 0 ? primaryBuckets : snapshot.buckets.slice(0, 2);
  const parts = shown.map(b => `${sanitizeTerminalText(b.label, 12)}=${b.remainingPercent}%`);
  const detail =
    parts.length > 0
      ? parts.join(" ")
      : snapshot.error
        ? sanitizeTerminalText(snapshot.error, 120)
        : "—";
  return `${sanitizeTerminalText(snapshot.name, 32)}\t${snapshot.status}\t${detail}`;
}

export function isTrackableHarness(
  harness: HarnessConfig,
  which: (command: string) => string | null,
): boolean {
  return which(harness.command) !== null && resolveCollectorKind(harness) !== "unsupported";
}

export interface RecordBatchOptions {
  ifOlderThanSeconds?: number | null;
}

export async function runRecordBatch(
  harnesses: readonly HarnessConfig[],
  ctx: CollectorContext,
  store: HistoryStore,
  options?: RecordBatchOptions,
): Promise<RecordBatchResult> {
  const minAgeMs =
    options?.ifOlderThanSeconds != null ? options.ifOlderThanSeconds * 1_000 : null;
  const writeErrors: string[] = [];
  const skipped = new Set<string>();
  const toPoll: HarnessConfig[] = [];

  for (const harness of harnesses) {
    if (minAgeMs !== null && isTrackableHarness(harness, ctx.which)) {
      try {
        if (!store.claimCheck(harness.name, ctx.now(), minAgeMs)) {
          skipped.add(harness.name);
          continue;
        }
      } catch (error) {
        const detail = sanitizeTerminalText(
          error instanceof Error ? error.message : String(error),
          160,
        );
        writeErrors.push(`${sanitizeTerminalText(harness.name, 32)}: ${detail || "history write failed"}`);
        continue;
      }
    }
    toPoll.push(harness);
  }

  const coordinator = createRefreshCoordinator(ctx);
  const collected = new Map<string, { snapshot: HarnessSnapshot; nowMs: number }>();

  await coordinator.refreshAll(toPoll, snapshot => {
    collected.set(snapshot.name, { snapshot, nowMs: ctx.now() });
  });

  const lines: string[] = [];
  let supportedAvailable = 0;
  let liveSucceeded = 0;

  for (const harness of harnesses) {
    if (skipped.has(harness.name)) {
      lines.push(`${sanitizeTerminalText(harness.name, 32)}\tskipped\tchecked recently`);
      continue;
    }
    const entry = collected.get(harness.name);
    if (!entry) continue;
    const { snapshot, nowMs } = entry;
    lines.push(formatRecordSummary(snapshot));

    if (snapshot.status !== "missing" && snapshot.status !== "unsupported") {
      supportedAvailable++;
      try {
        store.recordCheck(snapshot.name, nowMs, snapshot.retryAtMs ?? null);
      } catch (error) {
        const detail = sanitizeTerminalText(
          error instanceof Error ? error.message : String(error),
          160,
        );
        writeErrors.push(`${sanitizeTerminalText(snapshot.name, 32)}: ${detail || "history write failed"}`);
      }
      if (snapshot.status === "live" && snapshot.source === "live") {
        try {
          store.recordLiveSnapshot(snapshot, nowMs);
          liveSucceeded++;
        } catch (error) {
          const detail = sanitizeTerminalText(
            error instanceof Error ? error.message : String(error),
            160,
          );
          writeErrors.push(`${sanitizeTerminalText(snapshot.name, 32)}: ${detail || "history write failed"}`);
        }
      }
    }
  }

  const exitCode =
    writeErrors.length > 0 || (supportedAvailable > 0 && liveSucceeded === 0) ? 1 : 0;

  return { lines, writeErrors, exitCode };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface PendingBackfillWindow {
  bucketId: string;
  windowKind: string;
  durationMs: number;
  resetAtMs: number;
  maxUsedPercent: number;
  bins: Map<number, BackfillBinSample>;
}

export async function backfillCodexSessions(deps: {
  fs: FileSystem;
  codexHome: string;
  store: HistoryStore;
  nowMs: number;
  harnessName?: string;
}): Promise<BackfillSummary> {
  const harness = deps.harnessName ?? "codex";
  const sessionsDir = join(deps.codexHome, "sessions");
  const files = await deps.fs.listFiles(sessionsDir, ".jsonl");
  if (files.length === 0) {
    return { scannedFiles: 0, windowsRecorded: 0, samplesRecorded: 0 };
  }

  const windowsByBucket = new Map<string, PendingBackfillWindow[]>();
  let scannedFiles = 0;

  for (const file of [...files].sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path))) {
    const text = await deps.fs.readText(file.path);
    if (text === null) continue;
    scannedFiles++;

    for (const rawLine of text.split("\n")) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (
        !isPlainRecord(entry) ||
        entry.type !== "event_msg" ||
        !isPlainRecord(entry.payload) ||
        entry.payload.type !== "token_count" ||
        !isPlainRecord(entry.payload.rate_limits)
      ) {
        continue;
      }
      const tsMs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
      if (!Number.isFinite(tsMs)) continue;

      let parsed;
      try {
        parsed = parseCodexRateLimits(entry.payload.rate_limits);
      } catch {
        continue;
      }

      for (const bucket of parsed.buckets) {
        const progress = computeWindowProgress(bucket, tsMs);
        if (progress === null) continue;
        const usedPercent = Math.max(0, Math.min(100, Math.round(100 - bucket.remainingPercent)));
        const tolerance = clusterToleranceMs(progress.durationMs);

        let list = windowsByBucket.get(bucket.id);
        if (!list) {
          list = [];
          windowsByBucket.set(bucket.id, list);
        }

        let target = list.find(
          w =>
            w.durationMs === progress.durationMs &&
            Math.abs(w.resetAtMs - progress.resetAtMs) <= tolerance,
        );
        let bin = progress.progressBin;
        if (!target) {
          if (usedPercent === 0) continue;
          target = {
            bucketId: bucket.id,
            windowKind: bucket.window,
            durationMs: progress.durationMs,
            resetAtMs: progress.resetAtMs,
            maxUsedPercent: usedPercent,
            bins: new Map(),
          };
          list.push(target);
        } else {
          if (usedPercent > target.maxUsedPercent) {
            target.maxUsedPercent = usedPercent;
          }
          const anchoredRem = target.resetAtMs - tsMs;
          if (anchoredRem >= 0 && anchoredRem <= progress.durationMs + CLOCK_SKEW_TOLERANCE_MS) {
            const anchoredElapsed = Math.max(0, Math.min(1, 1 - anchoredRem / progress.durationMs));
            bin = Math.min(19, Math.floor(anchoredElapsed * 20));
          }
        }

        const prevSample = target.bins.get(bin);
        if (!prevSample || tsMs >= prevSample.sampledAtMs) {
          target.bins.set(bin, { usedPercent, sampledAtMs: tsMs });
        }
      }
    }
  }

  let windowsRecorded = 0;
  let samplesRecorded = 0;

  for (const list of windowsByBucket.values()) {
    for (const win of list) {
      if (win.maxUsedPercent <= 0 || win.bins.size === 0) continue;

      // For completed windows, carry forward the final observed usedPercent into remaining bins
      // (within a fixed window, usage is monotonically non-decreasing; carrying forward removes
      // late-window survivorship bias toward 100%-capped sessions).
      if (win.resetAtMs <= deps.nowMs) {
        let lastBin = -1;
        for (const bin of win.bins.keys()) {
          if (bin > lastBin) lastBin = bin;
        }
        const lastSample = win.bins.get(lastBin);
        if (lastSample && lastBin >= 0 && lastBin < 19) {
          for (let b = lastBin + 1; b <= 19; b++) {
            win.bins.set(b, {
              usedPercent: lastSample.usedPercent,
              sampledAtMs: lastSample.sampledAtMs,
            });
          }
        }
      }

      const upserted = deps.store.recordWindowBins({
        harness,
        bucketId: win.bucketId,
        windowKind: win.windowKind,
        durationMs: win.durationMs,
        resetAtMs: win.resetAtMs,
        bins: win.bins,
      });
      if (upserted > 0) {
        windowsRecorded++;
        samplesRecorded += upserted;
      }
    }
  }

  return { scannedFiles, windowsRecorded, samplesRecorded };
}
