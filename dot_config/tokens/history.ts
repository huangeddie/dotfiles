import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HarnessConfig } from "../agent-launcher/select";
import { createRefreshCoordinator, type CollectorContext } from "./collectors/registry";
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
  historicalMedian: number | null;
  historicalMean: number | null;
}

export interface HistoryStore {
  recordLiveSnapshot(snapshot: HarnessSnapshot, nowMs: number): void;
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

function medianRounded(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return Math.round(sorted[mid]!);
  }
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function meanRounded(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return Math.round(sum / values.length);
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

  const validSamples = historicalUsedPercents.filter(v => Number.isFinite(v));
  const sampleCount = validSamples.length;
  const historicalMedian = medianRounded(validSamples);
  const historicalMean = meanRounded(validSamples);

  const currentUsedPercent = Math.max(0, Math.min(100, Math.round(100 - bucket.remainingPercent)));
  const useHistorical = sampleCount >= MIN_HISTORICAL_SAMPLES && historicalMedian !== null;
  const baselineKind: PaceBaselineKind = useHistorical ? "median" : "pace";
  const baselinePercent = useHistorical ? historicalMedian : progress.elapsedPercent;
  const deltaPercent = currentUsedPercent - baselinePercent;

  const signal: PaceSignal =
    deltaPercent < -NEUTRAL_DELTA_THRESHOLD
      ? "under"
      : deltaPercent > NEUTRAL_DELTA_THRESHOLD
        ? "over"
        : "on-pace";

  return {
    elapsedPercent: progress.elapsedPercent,
    progressBin: progress.progressBin,
    currentUsedPercent,
    baselineKind,
    baselinePercent,
    deltaPercent,
    signal,
    sampleCount,
    historicalMedian,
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
    [string, string, number, number]
  >(`
    SELECT id, reset_at_ms, max_used_percent, last_seen_ms
    FROM quota_windows
    WHERE harness = ?1
      AND bucket_id = ?2
      AND reset_at_ms BETWEEN ?3 AND ?4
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

  const queryHistoricalBinStmt = db.query<
    { used_percent: number },
    [string, string, number, number, number]
  >(`
    SELECT s.used_percent
    FROM quota_bin_samples s
    JOIN quota_windows w ON w.id = s.window_id
    WHERE w.harness = ?1
      AND w.bucket_id = ?2
      AND s.progress_bin = ?3
      AND w.max_used_percent > 0
      AND ABS(w.reset_at_ms - ?4) > ?5
  `);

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

  return {
    recordLiveSnapshot(snapshot: HarnessSnapshot, nowMs: number): void {
      if (snapshot.status !== "live" || snapshot.source !== "live" || snapshot.buckets.length === 0) {
        return;
      }
      recordTransaction.immediate(snapshot, nowMs);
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

export async function runRecordBatch(
  harnesses: readonly HarnessConfig[],
  ctx: CollectorContext,
  store: HistoryStore,
): Promise<RecordBatchResult> {
  const coordinator = createRefreshCoordinator(ctx);
  const collected = new Map<string, { snapshot: HarnessSnapshot; nowMs: number }>();

  await coordinator.refreshAll(harnesses, snapshot => {
    collected.set(snapshot.name, { snapshot, nowMs: ctx.now() });
  });

  const lines: string[] = [];
  const writeErrors: string[] = [];
  let supportedAvailable = 0;
  let liveSucceeded = 0;

  for (const harness of harnesses) {
    const entry = collected.get(harness.name);
    if (!entry) continue;
    const { snapshot, nowMs } = entry;
    lines.push(formatRecordSummary(snapshot));

    if (snapshot.status !== "missing" && snapshot.status !== "unsupported") {
      supportedAvailable++;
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
