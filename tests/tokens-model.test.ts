import { describe, expect, test } from "bun:test";
import type { HarnessConfig } from "../dot_config/agent-launcher/select";
import { computePaceComparison, type BucketPace } from "../dot_config/tokens/history";
import {
  buildBulletRailCells,
  createInitialState,
  formatAge,
  formatCountdown,
  formatHistoryWarning,
  formatPaceCompact,
  formatPaceDetail,
  formatTokenCount,
  mergeHarnessUpdate,
  parseArgs,
  remainingFromFraction,
  remainingFromUsedPercent,
  renderProgressBar,
  resolveHistoryWarning,
  sanitizeTerminalText,
  updateDashboard,
  type HarnessSnapshot,
  type LocalTokenUsage,
  type QuotaBucket,
} from "../dot_config/tokens/model";
import { buildRailChunks, formatHarnessLines } from "../dot_config/tokens/ui";

const sampleHarnesses: HarnessConfig[] = [
  {
    name: "agy",
    command: "agy",
    modelFlag: "--model",
    models: [{ name: "gemini-4-neon-high" }],
  },
  {
    name: "claude",
    command: "claude",
    modelFlag: "--model",
    effortFlag: "--effort",
    models: [{ name: "opus", effort: "high" }],
  },
  {
    name: "codex",
    command: "codex",
    modelFlag: "--model",
    effortFlag: "--profile",
    models: [{ name: "gpt-6.3-astra", effort: "high" }],
  },
];

const sampleBucket: QuotaBucket = {
  id: "5h",
  group: "default",
  label: "5h",
  window: "5h",
  remainingPercent: 78,
  resetAt: "2026-12-30T03:50:00Z",
  primary: true,
};

const sampleLocalTokens: LocalTokenUsage = {
  today: {
    inputTokens: 1_200,
    cachedInputTokens: 45_000,
    cacheWriteTokens: 800,
    outputTokens: 3_000,
    totalTokens: 50_000,
  },
  byModel: [
    {
      model: "opus",
      inputTokens: 1_200,
      cachedInputTokens: 45_000,
      cacheWriteTokens: 800,
      outputTokens: 3_000,
      totalTokens: 50_000,
    },
  ],
  scannedFiles: 2,
};

describe("tokens model", () => {
  test("parseArgs_defaults_to_five_minute_interval_without_help", () => {
    expect(parseArgs([])).toEqual({
      help: false,
      record: false,
      backfill: false,
      sync: false,
      exportHistory: false,
      intervalSeconds: 300,
      harness: null,
      ifOlderThanSeconds: null,
    });
  });

  test("parseArgs_accepts_interval_and_help_and_rejects_invalid_values", () => {
    const defaults = {
      help: false,
      record: false,
      backfill: false,
      sync: false,
      exportHistory: false,
      intervalSeconds: 300,
      harness: null,
      ifOlderThanSeconds: null,
    };
    expect(parseArgs(["--interval", "30"])).toEqual({ ...defaults, intervalSeconds: 30 });
    expect(parseArgs(["--interval=15"])).toEqual({ ...defaults, intervalSeconds: 15 });
    expect(parseArgs(["--help"])).toEqual({ ...defaults, help: true });
    expect(parseArgs(["-h"])).toEqual({ ...defaults, help: true });
    expect(() => parseArgs(["--interval"])).toThrow();
    expect(() => parseArgs(["--interval", "0"])).toThrow();
    expect(() => parseArgs(["--interval", "-5"])).toThrow();
    expect(() => parseArgs(["--interval", "abc"])).toThrow();
    expect(() => parseArgs(["--interval", "1.5"])).toThrow();
    expect(() => parseArgs(["--unknown"])).toThrow();
    expect(() => parseArgs(["positional"])).toThrow();
  });

  test("parseArgs_supports_record_and_rejects_record_with_interval", () => {
    expect(parseArgs(["--record"])).toEqual({
      help: false,
      record: true,
      backfill: false,
      sync: false,
      exportHistory: false,
      intervalSeconds: 300,
      harness: null,
      ifOlderThanSeconds: null,
    });
    expect(() => parseArgs(["--record", "--interval", "30"])).toThrow();
    expect(() => parseArgs(["--interval", "30", "--record"])).toThrow();
  });

  test("parseArgs_supports_backfill_and_rejects_conflicts_with_record_or_interval", () => {
    expect(parseArgs(["--backfill"])).toEqual({
      help: false,
      record: false,
      backfill: true,
      sync: false,
      exportHistory: false,
      intervalSeconds: 300,
      harness: null,
      ifOlderThanSeconds: null,
    });
    expect(() => parseArgs(["--backfill", "--record"])).toThrow();
    expect(() => parseArgs(["--backfill", "--interval", "30"])).toThrow();
    expect(() => parseArgs(["--interval", "30", "--backfill"])).toThrow();
  });

  test("parseArgs_supports_sync_and_export_and_rejects_conflicts", () => {
    const none = {
      help: false,
      record: false,
      backfill: false,
      sync: false,
      exportHistory: false,
      intervalSeconds: 300,
      harness: null,
      ifOlderThanSeconds: null,
    };
    expect(parseArgs(["--sync"])).toEqual({ ...none, sync: true });
    expect(parseArgs(["--export"])).toEqual({ ...none, exportHistory: true });

    const modes = ["--record", "--backfill", "--sync", "--export"];
    for (const mode of modes) {
      expect(() => parseArgs([mode, "--interval", "30"])).toThrow(mode);
      for (const other of modes.filter(m => m !== mode)) {
        expect(() => parseArgs([mode, other])).toThrow("cannot be combined");
      }
    }
  });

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

  test("formatPaceCompact_and_formatPaceDetail_render_under_over_neutral_and_cold_start", () => {
    const underMed: BucketPace = {
      elapsedPercent: 12,
      progressBin: 2,
      currentUsedPercent: 50,
      baselineKind: "median",
      baselinePercent: 74,
      deltaPercent: -24,
      signal: "under",
      sampleCount: 9,
      historicalMin: 6,
      historicalP25: 57,
      historicalMedian: 74,
      historicalP75: 100,
      historicalMax: 100,
      historicalMean: 71,
    };
    expect(formatPaceCompact(underMed, false)).toBe("▼  50% / 74% med");
    expect(formatPaceCompact(underMed, true)).toBe("▼ 50/74m");
    expect(formatPaceDetail("5h", underMed)).toBe(
      "5h  12% elapsed · p25 57 · med 74 · p75 100 · range 6–100 · mean 71 (n=9)",
    );

    const overMed: BucketPace = {
      ...underMed,
      currentUsedPercent: 74,
      baselinePercent: 60,
      deltaPercent: 14,
      signal: "over",
      historicalMedian: 60,
    };
    expect(formatPaceCompact(overMed, false)).toBe("▲  74% / 60% med");
    expect(formatPaceCompact(overMed, true)).toBe("▲ 74/60m");

    const neutralMed: BucketPace = {
      ...underMed,
      currentUsedPercent: 26,
      baselinePercent: 28,
      deltaPercent: -2,
      signal: "on-pace",
      historicalMedian: 28,
    };
    expect(formatPaceCompact(neutralMed, false)).toBe("·  26% / 28% med");
    expect(formatPaceCompact(neutralMed, true)).toBe("· 26/28m");

    const coldPace: BucketPace = {
      elapsedPercent: 92,
      progressBin: 18,
      currentUsedPercent: 22,
      baselineKind: "pace",
      baselinePercent: 92,
      deltaPercent: -70,
      signal: "under",
      sampleCount: 1,
      historicalMin: 65,
      historicalP25: 65,
      historicalMedian: 65,
      historicalP75: 65,
      historicalMax: 65,
      historicalMean: 65,
    };
    expect(formatPaceCompact(coldPace, false)).toBe("▼  22% / 92% pace");
    expect(formatPaceCompact(coldPace, true)).toBe("▼ 22/92p");
    expect(formatPaceDetail("5h", coldPace)).toBe(
      "5h  92% elapsed · 22% used · pace 92% (n=1/3)",
    );
  });

  test("formatHarnessLines_always_shows_credits_and_adds_their_detail_when_expanded", () => {
    const snap = createInitialState([sampleHarnesses[1]!], new Set(["claude"]), 1_000).harnesses[0]!;
    const harness = { ...snap, credits: "none left", creditsDetail: "$0.00 of $40.00 cap spent" };
    const collapsed = formatHarnessLines(harness, false, false, 100, 1_000).join("\n");
    const expanded = formatHarnessLines(harness, false, true, 100, 1_000).join("\n");
    expect(collapsed).toMatch(/credits +none left/);
    expect(collapsed).not.toContain("cap spent");
    expect(expanded).toMatch(/credits +none left/);
    expect(expanded).toContain("$0.00 of $40.00 cap spent");
  });

  test("wide rails distinguish 35% usage from the band starting at 38%", () => {
    const now = Date.parse("2026-12-29T23:11:00Z");
    const bucket = { ...sampleBucket, remainingPercent: 65 };
    const pace = computePaceComparison(bucket, now, [71, 38, 45, 36, 9, 100, 100, 97])!;
    const snap = createInitialState([sampleHarnesses[2]!], new Set(["codex"]), now).harnesses[0]!;
    const lines = formatHarnessLines({
      ...snap, status: "live", buckets: [bucket], paces: { "5h": pace },
    }, false, false, 158, now);
    expect(lines[1]).toMatch(/━{3}│━+.*◆/);
    expect(lines[1]).toContain("━─▓");
    expect(lines[1]).toContain("35% / 58% med");
  });

  test("usage crosses the shaded quartile range and median without losing either layer", () => {
    const now = Date.parse("2026-12-29T23:11:00Z");
    const rail = (used: number) => {
      const bucket = { ...sampleBucket, remainingPercent: 100 - used };
      const pace = computePaceComparison(bucket, now, [0, 20, 50, 80, 100])!;
      return buildRailChunks(used, pace, 25);
    };
    const before = rail(12);
    const inside = rail(64);
    const past = rail(96);
    const band = before[5]!.bg;
    expect(band).toBeDefined();
    for (const cells of [before, inside, past]) {
      expect(cells[4]!.bg).toBeUndefined();
      expect(cells[20]!.bg).toBeUndefined();
      expect(cells[12]!.text).toBe("◆");
      for (const cell of cells.slice(5, 20)) expect(cell.bg?.toInts()).toEqual(band!.toInts());
    }
    const green = before[0]!.fg!.toInts();
    expect(before[12]!.fg!.toInts()).not.toEqual(green);
    expect(inside[12]!.fg!.toInts()).toEqual(green);
    expect(inside[15]!.fg!.toInts()).toEqual(green);
    expect(inside[16]!.fg!.toInts()).not.toEqual(green);
    expect(past[20]!.fg!.toInts()).toEqual(green);
  });

  test("buildBulletRailCells_aligns_used_iqr_median_and_pace_markers_and_handles_overshoot", () => {
    const codex7d: BucketPace = {
      elapsedPercent: 15,
      progressBin: 3,
      currentUsedPercent: 9,
      baselineKind: "median",
      baselinePercent: 27,
      deltaPercent: -18,
      signal: "under",
      sampleCount: 4,
      historicalMin: 8,
      historicalP25: 18,
      historicalMedian: 27,
      historicalP75: 38,
      historicalMax: 52,
      historicalMean: 29,
    };
    const cells7d = buildBulletRailCells(9, codex7d, 25);
    expect(cells7d).toHaveLength(25);
    expect(cells7d[0]?.kind).toBe("used");
    expect(cells7d[1]?.kind).toBe("used");
    expect(cells7d[2]?.kind).toBe("empty");
    expect(cells7d[6]).toEqual({ char: "◆", kind: "median", used: false, inIqr: true });
    expect(cells7d[4]).toEqual({ char: "│", kind: "pace", used: false, inIqr: true });
    expect(cells7d[9]?.kind).toBe("iqr");
    expect(cells7d[10]?.kind).toBe("empty");

    // Claude 5h overshoot: used 74% > med 60% & p75 70%
    const claude5h: BucketPace = {
      elapsedPercent: 67,
      progressBin: 13,
      currentUsedPercent: 74,
      baselineKind: "median",
      baselinePercent: 60,
      deltaPercent: 14,
      signal: "over",
      sampleCount: 6,
      historicalMin: 35,
      historicalP25: 48,
      historicalMedian: 60,
      historicalP75: 70,
      historicalMax: 88,
      historicalMean: 60,
    };
    const overshoot = buildBulletRailCells(74, claude5h, 25);
    expect(overshoot).toHaveLength(25);
    expect(overshoot[14]).toEqual({ char: "◆", kind: "median", used: true, inIqr: true });
    expect(overshoot[12]).toEqual({ char: "━", kind: "used", used: true, inIqr: true });
    expect(overshoot[16]).toEqual({ char: "│", kind: "pace", used: true, inIqr: true });
    expect(overshoot[17]?.kind).toBe("used");
    expect(overshoot[19]?.kind).toBe("empty");

    // Different percentages can round to the same column on a narrow rail.
    const combined = buildBulletRailCells(74, { ...claude5h, elapsedPercent: 61 }, 16);
    expect(combined).toHaveLength(16);
    expect(combined[9]).toEqual({ char: "◈", kind: "both", used: true, inIqr: true });
    expect(combined.filter(c => c.kind === "pace" || c.kind === "median")).toHaveLength(0);

    // Cold start linear pace at 92% -> Math.round(0.92 * 24) = 22
    const coldPace: BucketPace = {
      elapsedPercent: 92,
      progressBin: 18,
      currentUsedPercent: 22,
      baselineKind: "pace",
      baselinePercent: 92,
      deltaPercent: -70,
      signal: "under",
      sampleCount: 0,
      historicalMin: null,
      historicalP25: null,
      historicalMedian: null,
      historicalP75: null,
      historicalMax: null,
      historicalMean: null,
    };
    const coldCells = buildBulletRailCells(22, coldPace, 25);
    expect(coldCells).toHaveLength(25);
    expect(coldCells[22]).toEqual({ char: "│", kind: "pace", used: false, inIqr: false });
    expect(coldCells.some(c => c.kind === "iqr")).toBe(false);

    // Boundary safety
    expect(buildBulletRailCells(50, undefined, 0)).toEqual([]);
    const capped = buildBulletRailCells(
      100,
      {
        ...codex7d,
        historicalP25: 100,
        historicalMedian: 100,
        historicalP75: 100,
        baselinePercent: 100,
      },
      25,
    );
    expect(capped).toHaveLength(25);
    expect(capped[24]?.char).toBe("◆");
    const zeroUsed = buildBulletRailCells(0, undefined, 10);
    expect(zeroUsed).toHaveLength(10);
    expect(zeroUsed.every(c => c.kind === "empty")).toBe(true);
  });

  test("sanitizeTerminalText_strips_ansi_csi_osc_and_control_chars_and_truncates", () => {
    expect(sanitizeTerminalText("\r⠋ \x1b[31merror\x1b[0m\x1b]0;title\x07\nnext")).toBe(
      "⠋ error next",
    );
    expect(sanitizeTerminalText("hello\x1b]52;c;abc\x1b\\world\x00\x07!")).toBe("helloworld!");
    expect(sanitizeTerminalText("a".repeat(200), 20)).toBe(`${"a".repeat(19)}…`);
    expect(sanitizeTerminalText("short", 10)).toBe("short");
  });

  test("percentage_helpers_clamp_finite_values_and_reject_non_finite", () => {
    expect(remainingFromUsedPercent(59)).toBe(41);
    expect(remainingFromUsedPercent(105)).toBe(0);
    expect(remainingFromUsedPercent(-4)).toBe(100);
    expect(() => remainingFromUsedPercent(Number.NaN)).toThrow();
    expect(() => remainingFromUsedPercent(Number.POSITIVE_INFINITY)).toThrow();

    expect(remainingFromFraction(0.774)).toBe(77);
    expect(remainingFromFraction(0.8209)).toBe(82);
    expect(remainingFromFraction(-0.1)).toBe(0);
    expect(remainingFromFraction(1.2)).toBe(100);
    expect(() => remainingFromFraction(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => remainingFromFraction(Number.NaN)).toThrow();
  });

  test("formatTokenCount_formats_units_compactly", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(950)).toBe("950");
    expect(formatTokenCount(12_400)).toBe("12.4k");
    expect(formatTokenCount(16_882_837)).toBe("16.9M");
    expect(formatTokenCount(1_250_000_000)).toBe("1.3B");
  });

  test("formatCountdown_handles_future_elapsed_and_invalid_timestamps", () => {
    const now = Date.parse("2026-12-30T03:00:00Z");
    expect(formatCountdown("2026-12-30T03:23:00Z", now)).toBe("23m");
    expect(formatCountdown("2026-12-30T05:15:00Z", now)).toBe("2h 15m");
    expect(formatCountdown("2027-01-02T21:00:00Z", now)).toBe("3d 18h");
    expect(formatCountdown("2026-12-30T02:59:00Z", now)).toBe("now");
    expect(formatCountdown("2026-12-30T03:00:00Z", now)).toBe("now");
    expect(formatCountdown(null, now)).toBe("—");
    expect(formatCountdown("not-a-date", now)).toBe("—");
  });

  test("formatAge_formats_elapsed_time_compactly", () => {
    const now = 100_000;
    expect(formatAge(null, now)).toBe("—");
    expect(formatAge(98_000, now)).toBe("just now");
    expect(formatAge(58_000, now)).toBe("42s ago");
    expect(formatAge(100_000 - 180_000, now)).toBe("3m ago");
    expect(formatAge(100_000 - 7_200_000, now)).toBe("2h ago");
  });

  test("renderProgressBar_scales_and_clamps_to_width", () => {
    expect(renderProgressBar(50, 10)).toBe("█████░░░░░");
    expect(renderProgressBar(0, 4)).toBe("░░░░");
    expect(renderProgressBar(100, 4)).toBe("████");
    expect(renderProgressBar(150, 4)).toBe("████");
    expect(renderProgressBar(-10, 4)).toBe("░░░░");
    expect(renderProgressBar(50, 0)).toBe("");
  });

  test("mergeHarnessUpdate_preserves_last_good_data_as_stale_on_error", () => {
    const prev: HarnessSnapshot = {
      name: "claude",
      command: "claude",
      models: [{ name: "opus", effort: "high" }],
      status: "live",
      source: "live",
      plan: "max",
      credits: null,
      buckets: [sampleBucket],
      localTokens: sampleLocalTokens,
      lastSuccessAtMs: 1_000,
      lastAttemptAtMs: 1_000,
      error: null,
      refreshing: true,
    };

    const next: HarnessSnapshot = {
      name: "claude",
      command: "claude",
      models: [{ name: "opus", effort: "high" }],
      status: "error",
      source: "none",
      plan: null,
      credits: null,
      buckets: [],
      localTokens: null,
      lastSuccessAtMs: null,
      lastAttemptAtMs: 2_000,
      error: "HTTP 429\x1b[31m rate limited\x1b[0m",
      retryAtMs: 302_000,
      refreshing: false,
    };

    const merged = mergeHarnessUpdate(prev, next);
    expect(merged.status).toBe("stale");
    expect(merged.buckets).toEqual([sampleBucket]);
    expect(merged.localTokens).toEqual(sampleLocalTokens);
    expect(merged.plan).toBe("max");
    expect(merged.lastSuccessAtMs).toBe(1_000);
    expect(merged.lastAttemptAtMs).toBe(2_000);
    expect(merged.error).toBe("HTTP 429 rate limited");
    for (const expanded of [false, true]) {
      const lines = formatHarnessLines(merged, false, expanded, 100, 62_000);
      expect(lines.join("\n")).toContain("paused for 4m");
    }
    expect(merged.refreshing).toBe(false);
  });

  test("mergeHarnessUpdate_stays_error_when_no_prior_success", () => {
    const prev: HarnessSnapshot = {
      name: "claude",
      command: "claude",
      models: [{ name: "opus", effort: "high" }],
      status: "loading",
      source: "none",
      plan: null,
      credits: null,
      buckets: [],
      localTokens: null,
      lastSuccessAtMs: null,
      lastAttemptAtMs: 500,
      error: null,
      refreshing: true,
    };

    const next: HarnessSnapshot = {
      ...prev,
      status: "error",
      lastAttemptAtMs: 1_500,
      error: "credentials missing",
      refreshing: false,
    };

    const merged = mergeHarnessUpdate(prev, next);
    expect(merged.status).toBe("error");
    expect(merged.lastSuccessAtMs).toBeNull();
    expect(merged.error).toBe("credentials missing");
  });

  test("mergeHarnessUpdate_preserves_prior_live_buckets_when_cached_update_has_empty_buckets", () => {
    const prev: HarnessSnapshot = {
      name: "claude",
      command: "claude",
      models: [{ name: "opus", effort: "high" }],
      status: "live",
      source: "live",
      plan: "max",
      credits: "4.50 / 50.00 (9%)",
      buckets: [sampleBucket],
      localTokens: sampleLocalTokens,
      lastSuccessAtMs: 2_000,
      lastAttemptAtMs: 2_000,
      error: null,
      refreshing: true,
    };

    const next: HarnessSnapshot = {
      name: "claude",
      command: "claude",
      models: [{ name: "opus", effort: "high" }],
      status: "cached",
      source: "local-cache",
      plan: "max",
      credits: null,
      buckets: [],
      localTokens: sampleLocalTokens,
      lastSuccessAtMs: null,
      lastAttemptAtMs: 3_000,
      error: "credentials expired (run claude to refresh)",
      refreshing: false,
    };

    const merged = mergeHarnessUpdate(prev, next);
    expect(merged.status).toBe("stale");
    expect(merged.source).toBe("live");
    expect(merged.buckets).toEqual([sampleBucket]);
    expect(merged.credits).toBe("4.50 / 50.00 (9%)");
    expect(merged.lastSuccessAtMs).toBe(2_000);
    expect(merged.lastAttemptAtMs).toBe(3_000);
    expect(merged.error).toContain("credentials expired");
  });

  test("mergeHarnessUpdate_preserves_newer_live_buckets_when_cached_fallback_is_older", () => {
    const prev: HarnessSnapshot = {
      name: "codex",
      command: "codex",
      models: [{ name: "gpt-6.3-astra", effort: "high" }],
      status: "live",
      source: "live",
      plan: "plus",
      credits: "19211.48",
      buckets: [{ ...sampleBucket, remainingPercent: 80 }],
      localTokens: sampleLocalTokens,
      lastSuccessAtMs: 5_000,
      lastAttemptAtMs: 5_000,
      error: null,
      refreshing: true,
    };

    const olderFallback: HarnessSnapshot = {
      name: "codex",
      command: "codex",
      models: [{ name: "gpt-6.3-astra", effort: "high" }],
      status: "cached",
      source: "local-cache",
      plan: "plus",
      credits: "19211.48",
      buckets: [{ ...sampleBucket, remainingPercent: 40 }],
      localTokens: sampleLocalTokens,
      lastSuccessAtMs: 1_000,
      lastAttemptAtMs: 6_000,
      error: "live query failed (offline); showing last session",
      refreshing: false,
    };

    const merged = mergeHarnessUpdate(prev, olderFallback);
    expect(merged.status).toBe("stale");
    expect(merged.source).toBe("live");
    expect(merged.buckets[0]?.remainingPercent).toBe(80);
    expect(merged.lastSuccessAtMs).toBe(5_000);
    expect(merged.lastAttemptAtMs).toBe(6_000);
    expect(merged.error).toContain("live query failed");
  });

  test("live headers show each harness's last successful quota age once, even during a new poll", () => {
    const live: HarnessSnapshot = {
      ...sampleHarnesses[2]!,
      status: "live",
      source: "live",
      plan: "plus",
      credits: null,
      buckets: [sampleBucket],
      localTokens: sampleLocalTokens,
      lastSuccessAtMs: 58_000,
      lastAttemptAtMs: 99_000,
      error: null,
      refreshing: true,
    };
    const wide = formatHarnessLines(live, false, false, 110, 100_000);
    expect(wide[0]).toContain("plus · 42s ago");
    expect(wide[0]).toContain("today 50k");
    const narrow = formatHarnessLines(live, true, true, 40, 100_000);
    expect(narrow[0]).toContain("plus · 42s ago");
    expect(narrow[0]!.length).toBeLessThanOrEqual(40);
    expect(narrow.slice(1).join("\n")).not.toContain("42s ago");
    expect(narrow.slice(1).join("\n")).toContain("today 50k");
  });

  test("an inactive harness shows a hollow dot through refreshes, but never hides stale quota", () => {
    const loading = createInitialState([sampleHarnesses[1]!], new Set(["claude"]), 1_000);
    const live: HarnessSnapshot = {
      ...loading.harnesses[0]!,
      status: "live",
      source: "live",
      buckets: [sampleBucket],
      lastSuccessAtMs: 1_000,
    };
    const failed: HarnessSnapshot = { ...live, status: "error", source: "none", buckets: [], error: "down" };
    const dot = (state: typeof loading) =>
      /[●○◐✕]/.exec(formatHarnessLines(state.harnesses[0]!, false, false, 100, 2_000)[0]!)?.[0];

    let state = updateDashboard(loading, { type: "refreshResult", snapshot: live });
    expect(dot(state)).toBe("●");
    state = updateDashboard(state, { type: "activityUpdate", inactive: new Set(["claude"]) });
    expect(dot(state)).toBe("○");
    state = updateDashboard(state, { type: "refreshResult", snapshot: live });
    expect(dot(state)).toBe("○");
    expect(dot(updateDashboard(state, { type: "refreshResult", snapshot: failed }))).toBe("◐");
    expect(dot(updateDashboard(state, { type: "activityUpdate", inactive: new Set() }))).toBe("●");
  });

  test("formatHarnessLines_shows_error_and_omits_dash_on_collapsed_cached_rows", () => {
    const localOnlyClaude: HarnessSnapshot = {
      name: "claude",
      command: "claude",
      models: [{ name: "opus", effort: "high" }],
      status: "cached",
      source: "local-cache",
      plan: "max",
      credits: null,
      buckets: [],
      localTokens: sampleLocalTokens,
      lastSuccessAtMs: null,
      lastAttemptAtMs: 10_000,
      error: "credentials expired (run claude to refresh)",
      refreshing: false,
    };

    const claudeLines = formatHarnessLines(localOnlyClaude, false, false, 100, 10_000);
    expect(claudeLines[0]).toContain("local only");
    expect(claudeLines[0]).not.toContain("cached —");
    expect(claudeLines.some(line => line.includes("! credentials expired"))).toBe(true);

    const cachedCodex: HarnessSnapshot = {
      name: "codex",
      command: "codex",
      models: [{ name: "gpt-6.3-astra", effort: "high" }],
      status: "cached",
      source: "local-cache",
      plan: "plus",
      credits: null,
      buckets: [sampleBucket],
      localTokens: sampleLocalTokens,
      lastSuccessAtMs: 1_000,
      lastAttemptAtMs: 10_000,
      error: "live query failed (offline); showing last session",
      refreshing: false,
    };

    const codexLines = formatHarnessLines(cachedCodex, false, false, 100, 10_000);
    expect(codexLines[0]).toContain("cached 9s ago");
    expect(codexLines.some(line => line.includes("! live query failed"))).toBe(true);
  });

  test("updateDashboard_handles_selection_clamping_expand_toggle_and_configReload", () => {
    const initial = createInitialState(sampleHarnesses, new Set(["agy", "claude"]), 1_000);
    expect(initial.harnesses.map(h => [h.name, h.status])).toEqual([
      ["agy", "loading"],
      ["claude", "loading"],
      ["codex", "missing"],
    ]);
    expect(initial.selectedIndex).toBe(0);

    let state = updateDashboard(initial, { type: "move", delta: -5 });
    expect(state.selectedIndex).toBe(0);
    state = updateDashboard(state, { type: "move", delta: 10 });
    expect(state.selectedIndex).toBe(2);
    state = updateDashboard(state, { type: "move", delta: -1 });
    expect(state.selectedIndex).toBe(1);

    state = updateDashboard(state, { type: "toggleExpand" });
    expect(state.expanded.claude).toBe(true);
    state = updateDashboard(state, { type: "toggleExpand" });
    expect(state.expanded.claude).toBe(false);

    // Record live data for claude and a configWarning before reloading
    state = updateDashboard(state, {
      type: "refreshResult",
      snapshot: {
        name: "claude",
        command: "claude",
        models: [{ name: "opus", effort: "high" }],
        status: "live",
        source: "live",
        plan: "max",
        credits: null,
        buckets: [sampleBucket],
        localTokens: sampleLocalTokens,
        lastSuccessAtMs: 2_000,
        lastAttemptAtMs: 2_000,
        error: null,
        refreshing: false,
      },
    });
    state = updateDashboard(state, { type: "configWarning", message: "old warning" });
    expect(state.configWarning).toBe("old warning");

    const nextHarnesses: HarnessConfig[] = [
      {
        name: "claude",
        command: "claude",
        modelFlag: "--model",
        models: [{ name: "sonnet" }],
      },
      {
        name: "pi",
        command: "pi",
        modelFlag: "--model",
        models: [{ name: "gemini" }],
      },
    ];
    state = updateDashboard(state, {
      type: "configReload",
      harnesses: nextHarnesses,
      available: new Set(["claude"]),
      nowMs: 3_000,
    });

    expect(state.configWarning).toBeNull();
    expect(state.harnesses.map(h => h.name)).toEqual(["claude", "pi"]);
    expect(state.harnesses[0]?.status).toBe("live");
    expect(state.harnesses[0]?.models).toEqual([{ name: "sonnet" }]);
    expect(state.harnesses[0]?.buckets).toEqual([sampleBucket]);
    expect(state.harnesses[1]?.status).toBe("missing");
    expect(state.selectedIndex).toBe(1);
  });

  test("updateDashboard_configWarning_preserves_existing_harnesses_and_selection", () => {
    const initial = createInitialState(sampleHarnesses, new Set(["agy", "claude", "codex"]), 1_000);
    const moved = updateDashboard(initial, { type: "move", delta: 1 });
    const expanded = updateDashboard(moved, { type: "toggleExpand" });
    const warned = updateDashboard(expanded, {
      type: "configWarning",
      message: "Invalid TOML\x1b[31m at line 4\x1b[0m",
    });

    expect(warned.harnesses).toEqual(expanded.harnesses);
    expect(warned.selectedIndex).toBe(1);
    expect(warned.expanded).toEqual({ claude: true });
    expect(warned.configWarning).toBe("Invalid TOML at line 4");
  });

  test("updateDashboard_preserves_syncWarning_across_configReload_and_clears_it_on_success", () => {
    const available = new Set(["agy", "claude", "codex"]);
    let state = createInitialState(sampleHarnesses, available, 1_000);
    state = updateDashboard(state, { type: "syncWarning", message: "Mac Mini: unreachable" });
    state = updateDashboard(state, { type: "configReload", harnesses: sampleHarnesses, available, nowMs: 2_000 });
    expect(state.syncWarning).toBe("Mac Mini: unreachable");
    state = updateDashboard(state, { type: "syncWarning", message: null });
    expect(state.syncWarning).toBeNull();
  });

  test("updateDashboard_preserves_historyWarning_across_configReload_and_updates_paces", () => {
    const initial = createInitialState(sampleHarnesses, new Set(["agy", "claude", "codex"]), 1_000);
    const pace: BucketPace = {
      elapsedPercent: 50,
      progressBin: 10,
      currentUsedPercent: 50,
      baselineKind: "median",
      baselinePercent: 70,
      deltaPercent: -20,
      signal: "under",
      sampleCount: 8,
      historicalMin: 40,
      historicalP25: 60,
      historicalMedian: 70,
      historicalP75: 85,
      historicalMax: 95,
      historicalMean: 68,
    };

    let state = updateDashboard(initial, {
      type: "historyWarning",
      message: "SQLite readonly\x1b[31m!\x1b[0m",
    });
    expect(state.historyWarning).toBe("SQLite readonly!");

    state = updateDashboard(state, {
      type: "refreshResult",
      snapshot: {
        name: "claude",
        command: "claude",
        models: [{ name: "opus", effort: "high" }],
        status: "live",
        source: "live",
        plan: "max",
        credits: null,
        buckets: [sampleBucket],
        paces: { "5h": pace },
        localTokens: sampleLocalTokens,
        lastSuccessAtMs: 2_000,
        lastAttemptAtMs: 2_000,
        error: null,
        refreshing: false,
      },
    });
    state = updateDashboard(state, {
      type: "configWarning",
      message: "stale config warn",
    });
    state = updateDashboard(state, {
      type: "configReload",
      harnesses: sampleHarnesses,
      available: new Set(["agy", "claude", "codex"]),
      nowMs: 3_000,
    });
    expect(state.configWarning).toBeNull();
    expect(state.historyWarning).toBe("SQLite readonly!");

    const updatedPace: BucketPace = { ...pace, deltaPercent: -15, currentUsedPercent: 55 };
    state = updateDashboard(state, {
      type: "pacesUpdate",
      harnessName: "claude",
      paces: { "5h": updatedPace },
    });
    expect(state.harnesses[1]?.paces?.["5h"]).toEqual(updatedPace);

    // Subsequent transient error preserves prior paces alongside buckets
    state = updateDashboard(state, {
      type: "refreshResult",
      snapshot: {
        name: "claude",
        command: "claude",
        models: [{ name: "opus", effort: "high" }],
        status: "error",
        source: "none",
        plan: null,
        credits: null,
        buckets: [],
        localTokens: null,
        lastSuccessAtMs: null,
        lastAttemptAtMs: 4_000,
        error: "timeout",
        refreshing: false,
      },
    });
    expect(state.harnesses[1]?.status).toBe("stale");
    expect(state.harnesses[1]?.paces?.["5h"]).toEqual(updatedPace);
  });

  test("formatHarnessLines_displays_pace_on_bucket_lines_and_history_stats_when_expanded", () => {
    const pace: BucketPace = {
      elapsedPercent: 50,
      progressBin: 10,
      currentUsedPercent: 50,
      baselineKind: "median",
      baselinePercent: 70,
      deltaPercent: -20,
      signal: "under",
      sampleCount: 8,
      historicalMin: 40,
      historicalP25: 60,
      historicalMedian: 70,
      historicalP75: 85,
      historicalMax: 95,
      historicalMean: 68,
    };
    const snap: HarnessSnapshot = {
      name: "claude",
      command: "claude",
      models: [{ name: "opus", effort: "high" }],
      status: "live",
      source: "live",
      plan: "max",
      credits: null,
      buckets: [sampleBucket],
      paces: { "5h": pace },
      localTokens: sampleLocalTokens,
      lastSuccessAtMs: 10_000,
      lastAttemptAtMs: 10_000,
      error: null,
      refreshing: false,
    };

    const collapsed = formatHarnessLines(snap, false, false, 110, Date.parse("2026-12-30T01:30:00Z"));
    expect(collapsed[0]).toContain("today 50k (3k out)");
    expect(collapsed.some(l => l.includes("━") && l.includes("◆"))).toBe(true);
    expect(collapsed.some(l => l.includes("▼  50% / 70% med"))).toBe(true);
    expect(collapsed.some(l => l.includes("↻ in 2h 20m"))).toBe(true);

    const expanded = formatHarnessLines(snap, true, true, 110, Date.parse("2026-12-30T01:30:00Z"));
    expect(
      expanded.some(l =>
        l.includes("50% elapsed · p25 60 · med 70 · p75 85 · range 40–95 · mean 68 (n=8)"),
      ),
    ).toBe(true);
  });

  test("formatHarnessLines_renders_reset_now_and_dash_without_in_prefix", () => {
    const snap: HarnessSnapshot = {
      name: "codex",
      command: "codex",
      models: [{ name: "gpt-6.3-astra", effort: "high" }],
      status: "live",
      source: "live",
      plan: "plus",
      credits: null,
      buckets: [
        {
          id: "b1",
          group: "codex",
          label: "5h",
          window: "5h",
          remainingPercent: 50,
          resetAt: "2026-12-30T01:00:00Z", // elapsed relative to now
          primary: true,
        },
        {
          id: "b2",
          group: "codex",
          label: "7d",
          window: "weekly",
          remainingPercent: 80,
          resetAt: null,
          primary: true,
        },
      ],
      paces: {},
      localTokens: null,
      lastSuccessAtMs: Date.parse("2026-12-30T02:00:00Z"),
      lastAttemptAtMs: Date.parse("2026-12-30T02:00:00Z"),
      error: null,
      refreshing: false,
    };

    const lines = formatHarnessLines(snap, false, false, 110, Date.parse("2026-12-30T02:00:00Z"));
    expect(lines.some(l => l.includes("↻ now") && !l.includes("↻ in now"))).toBe(true);
    expect(lines.some(l => l.includes("↻ —") && !l.includes("↻ in —"))).toBe(true);
  });

  test("formatHarnessLines_disambiguates_duplicate_pace_labels_across_multiple_groups", () => {
    const gemPace: BucketPace = {
      elapsedPercent: 50,
      progressBin: 10,
      currentUsedPercent: 25,
      baselineKind: "median",
      baselinePercent: 50,
      deltaPercent: -25,
      signal: "under",
      sampleCount: 5,
      historicalMin: 20,
      historicalP25: 35,
      historicalMedian: 50,
      historicalP75: 70,
      historicalMax: 80,
      historicalMean: 48,
    };
    const thirdPartyPace: BucketPace = {
      elapsedPercent: 50,
      progressBin: 10,
      currentUsedPercent: 10,
      baselineKind: "pace",
      baselinePercent: 50,
      deltaPercent: -40,
      signal: "under",
      sampleCount: 1,
      historicalMin: 15,
      historicalP25: 15,
      historicalMedian: 15,
      historicalP75: 15,
      historicalMax: 15,
      historicalMean: 15,
    };
    const agySnap: HarnessSnapshot = {
      name: "agy",
      command: "agy",
      models: [{ name: "gemini-4-neon-high" }],
      status: "live",
      source: "live",
      plan: null,
      credits: null,
      buckets: [
        {
          id: "gemini-5h",
          group: "Gemini Models",
          label: "5h",
          window: "5h",
          remainingPercent: 75,
          resetAt: "2026-12-30T05:00:00Z",
          primary: true,
        },
        {
          id: "3p-5h",
          group: "Claude and GPT models",
          label: "5h",
          window: "5h",
          remainingPercent: 90,
          resetAt: "2026-12-30T05:00:00Z",
          primary: false,
        },
      ],
      paces: { "gemini-5h": gemPace, "3p-5h": thirdPartyPace },
      localTokens: null,
      lastSuccessAtMs: 10_000,
      lastAttemptAtMs: 10_000,
      error: null,
      refreshing: false,
    };

    const expanded = formatHarnessLines(agySnap, true, true, 120, 10_000);
    expect(expanded.some(l => l.includes("Gemini Models 5h"))).toBe(true);
    expect(expanded.some(l => l.includes("Claude and GPT models 5h"))).toBe(true);

    // On a standard 80-col terminal (width = 78), expanded quartile details wrap within width instead of clipping
    const expanded80 = formatHarnessLines(agySnap, true, true, 78, 10_000);
    const detailLines = expanded80.filter(l => l.includes("elapsed") || l.includes("range ") || l.includes("(n="));
    expect(detailLines.length).toBeGreaterThanOrEqual(2);
    for (const line of detailLines) {
      expect(line.length).toBeLessThanOrEqual(78);
    }
    expect(expanded80.join("\n")).toContain("mean 48 (n=5)");
  });

  test("resolveHistoryWarning_keeps_write_error_until_a_write_actually_succeeds", () => {
    let warn = resolveHistoryWarning(
      { writeError: null, readError: null },
      { wrote: true, writeError: "SQLITE_READONLY" },
    );
    expect(formatHistoryWarning(warn)).toBe("SQLITE_READONLY");

    // Non-DB / read-only refresh must NOT clear the write error
    warn = resolveHistoryWarning(warn, { wrote: false, read: true, readError: null });
    expect(formatHistoryWarning(warn)).toBe("SQLITE_READONLY");

    // Only a successful write clears writeError
    warn = resolveHistoryWarning(warn, { wrote: true, writeError: null });
    expect(formatHistoryWarning(warn)).toBeNull();
  });
});
