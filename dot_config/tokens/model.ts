import type { HarnessConfig, ModelConfig } from "../agent-launcher/select";
import { MIN_HISTORICAL_SAMPLES, type BucketPace } from "./history";

export const DEFAULT_INTERVAL_SECONDS = 300;
export const LOCAL_REFRESH_SECONDS = 5;
export const ACTIVITY_CHECK_SECONDS = 60;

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

export type QuotaWindow = "5h" | "weekly" | (string & {});

export interface QuotaBucket {
  id: string;
  group: string;
  label: string;
  window: QuotaWindow;
  remainingPercent: number;
  resetAt: string | null;
  primary?: boolean;
}

export interface TokenTotals {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ModelTokenCount extends TokenTotals {
  model: string;
}

export interface LocalTokenUsage {
  today: TokenTotals;
  byModel: ModelTokenCount[];
  scannedFiles: number;
}

export type HarnessStatus =
  | "loading"
  | "live"
  | "cached"
  | "stale"
  | "error"
  | "missing"
  | "unsupported";

export type SnapshotSource = "live" | "local-cache" | "none";

export interface HarnessSnapshot {
  name: string;
  command: string;
  models: ModelConfig[];
  status: HarnessStatus;
  source: SnapshotSource;
  plan: string | null;
  /** Usage credits outside the subscription, ready to display. */
  credits: string | null;
  creditsDetail?: string | null;
  buckets: QuotaBucket[];
  paces?: Record<string, BucketPace>;
  localTokens: LocalTokenUsage | null;
  lastSuccessAtMs: number | null;
  lastAttemptAtMs: number | null;
  retryAtMs?: number;
  error: string | null;
  refreshing: boolean;
  /** No agent on any machine was seen using it at the last activity check. */
  inactive?: boolean;
}

export interface DashboardState {
  harnesses: HarnessSnapshot[];
  selectedIndex: number;
  expanded: Record<string, boolean>;
  nowMs: number;
  configWarning: string | null;
  historyWarning: string | null;
  syncWarning: string | null;
}

export type DashboardAction =
  | { type: "move"; delta: number }
  | { type: "toggleExpand" }
  | { type: "refreshStart"; harnessName?: string; nowMs: number }
  | { type: "refreshResult"; snapshot: HarnessSnapshot }
  | { type: "pacesUpdate"; harnessName: string; paces: Record<string, BucketPace> }
  | { type: "localTokensResult"; harnessName: string; localTokens: LocalTokenUsage | null; nowMs: number }
  | { type: "activityUpdate"; inactive: ReadonlySet<string> }
  | { type: "tick"; nowMs: number }
  | { type: "configReload"; harnesses: readonly HarnessConfig[]; available: ReadonlySet<string>; nowMs: number }
  | { type: "configWarning"; message: string | null }
  | { type: "historyWarning"; message: string | null }
  | { type: "syncWarning"; message: string | null };

function parsePositiveInteger(raw: string, flag: string): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${flag} requires a positive integer number of seconds (got "${raw}")`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${flag} requires a positive integer number of seconds (got "${raw}")`);
  }
  return value;
}

function parseNonEmptyName(raw: string, flag: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${flag} requires a non-empty harness name`);
  }
  return trimmed;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  let help = false;
  const modes = new Set<string>();
  let intervalSet = false;
  let intervalSeconds = DEFAULT_INTERVAL_SECONDS;
  let harness: string | null = null;
  let ifOlderThanSeconds: number | null = null;
  let endOfOptions = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!endOfOptions) {
      if (arg === "--") {
        endOfOptions = true;
        continue;
      }
      if (arg === "-h" || arg === "--help") {
        help = true;
        continue;
      }
      if (arg === "--record" || arg === "--backfill" || arg === "--sync" || arg === "--export") {
        modes.add(arg);
        continue;
      }
      if (arg === "--interval") {
        const next = argv[i + 1];
        if (next === undefined) {
          throw new Error("--interval requires a value");
        }
        intervalSeconds = parsePositiveInteger(next, "--interval");
        intervalSet = true;
        i++;
        continue;
      }
      if (arg.startsWith("--interval=")) {
        intervalSeconds = parsePositiveInteger(arg.slice("--interval=".length), "--interval");
        intervalSet = true;
        continue;
      }
      if (arg === "--harness") {
        const next = argv[i + 1];
        if (next === undefined) {
          throw new Error("--harness requires a value");
        }
        harness = parseNonEmptyName(next, "--harness");
        i++;
        continue;
      }
      if (arg.startsWith("--harness=")) {
        harness = parseNonEmptyName(arg.slice("--harness=".length), "--harness");
        continue;
      }
      if (arg === "--if-older-than") {
        const next = argv[i + 1];
        if (next === undefined) {
          throw new Error("--if-older-than requires a value");
        }
        ifOlderThanSeconds = parsePositiveInteger(next, "--if-older-than");
        i++;
        continue;
      }
      if (arg.startsWith("--if-older-than=")) {
        ifOlderThanSeconds = parsePositiveInteger(arg.slice("--if-older-than=".length), "--if-older-than");
        continue;
      }
      if (arg.startsWith("-")) {
        throw new Error(`unknown option: ${arg}`);
      }
    }
    throw new Error(`unexpected argument: ${arg}`);
  }

  if (!help) {
    const [mode, conflict = intervalSet ? "--interval" : undefined] = modes;
    if (mode !== undefined && conflict !== undefined) {
      throw new Error(`${mode} cannot be combined with ${conflict}`);
    }
    if (harness !== null && !modes.has("--record")) {
      throw new Error("--harness requires --record");
    }
    if (ifOlderThanSeconds !== null && !modes.has("--record")) {
      throw new Error("--if-older-than requires --record");
    }
  }

  return {
    help,
    record: modes.has("--record"),
    backfill: modes.has("--backfill"),
    sync: modes.has("--sync"),
    exportHistory: modes.has("--export"),
    intervalSeconds,
    harness,
    ifOlderThanSeconds,
  };
}

const ANSI_OSC_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OTHER_ESC_PATTERN = /\x1b[@-Z\\-_]/g;

export function sanitizeTerminalText(text: string, maxLength?: number): string {
  const withoutAnsi = text
    .replace(ANSI_OSC_PATTERN, "")
    .replace(ANSI_CSI_PATTERN, "")
    .replace(ANSI_OTHER_ESC_PATTERN, "");

  let cleaned = "";
  for (let i = 0; i < withoutAnsi.length; i++) {
    const code = withoutAnsi.charCodeAt(i);
    if (code === 0x0a || code === 0x0d || code === 0x09) {
      cleaned += " ";
    } else if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      continue;
    } else {
      cleaned += withoutAnsi[i]!;
    }
  }

  const collapsed = cleaned.replace(/\s+/g, " ").trim();
  if (maxLength !== undefined && maxLength > 0 && collapsed.length > maxLength) {
    if (maxLength === 1) {
      return "…";
    }
    return `${collapsed.slice(0, maxLength - 1)}…`;
  }
  return collapsed;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function remainingFromUsedPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) {
    throw new Error(`usedPercent must be finite (got ${usedPercent})`);
  }
  return clampPercent(100 - usedPercent);
}

export function remainingFromFraction(fraction: number): number {
  if (!Number.isFinite(fraction)) {
    throw new Error(`fraction must be finite (got ${fraction})`);
  }
  return clampPercent(fraction * 100);
}

export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) {
    return "0";
  }
  if (count < 1_000) {
    return String(Math.round(count));
  }
  const units: Array<[number, string]> = [
    [1_000_000_000, "B"],
    [1_000_000, "M"],
    [1_000, "k"],
  ];
  for (const [threshold, suffix] of units) {
    if (count >= threshold) {
      const scaled = count / threshold;
      const formatted = scaled >= 100 ? Math.round(scaled).toString() : scaled.toFixed(1).replace(/\.0$/, "");
      return `${formatted}${suffix}`;
    }
  }
  return String(Math.round(count));
}

export function formatCountdown(resetAt: string | number | null, nowMs: number): string {
  if (resetAt === null) {
    return "—";
  }
  const targetMs = typeof resetAt === "number" ? resetAt : Date.parse(resetAt);
  if (!Number.isFinite(targetMs)) {
    return "—";
  }
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    return "now";
  }
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${minutes}m`;
}

export function formatAge(timestampMs: number | null, nowMs: number): string {
  if (timestampMs === null || !Number.isFinite(timestampMs)) {
    return "—";
  }
  const diffSeconds = Math.max(0, Math.floor((nowMs - timestampMs) / 1_000));
  if (diffSeconds < 5) {
    return "just now";
  }
  if (diffSeconds < 60) {
    return `${diffSeconds}s ago`;
  }
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

export function renderProgressBar(remainingPercent: number, width: number): string {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) {
    return "";
  }
  const clamped = Number.isFinite(remainingPercent)
    ? Math.max(0, Math.min(100, remainingPercent))
    : 0;
  const filled = Math.round((clamped / 100) * safeWidth);
  return `${"█".repeat(filled)}${"░".repeat(safeWidth - filled)}`;
}

export type BulletCellKind = "used" | "iqr" | "median" | "pace" | "both" | "empty";

export interface BulletRailCell {
  char: "━" | "▓" | "◆" | "│" | "◈" | "─";
  kind: BulletCellKind;
  used: boolean;
  inIqr: boolean;
}

function percentToCellIndex(percent: number, width: number): number {
  if (width <= 1) return 0;
  const clamped = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;
  return Math.max(0, Math.min(width - 1, Math.round((clamped / 100) * (width - 1))));
}

export function buildBulletRailCells(
  usedPercent: number,
  pace: BucketPace | undefined,
  width: number,
): BulletRailCell[] {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) {
    return [];
  }

  const clampedUsed = Number.isFinite(usedPercent) ? Math.max(0, Math.min(100, usedPercent)) : 0;
  const usedCells = Math.max(0, Math.min(safeWidth, Math.round((clampedUsed / 100) * safeWidth)));

  const hasHistoricalBand =
    pace !== undefined &&
    pace.baselineKind === "median" &&
    pace.historicalP25 !== null &&
    pace.historicalP75 !== null &&
    pace.historicalMedian !== null;

  const iqrStart = hasHistoricalBand ? percentToCellIndex(pace.historicalP25!, safeWidth) : -1;
  const iqrEnd = hasHistoricalBand ? percentToCellIndex(pace.historicalP75!, safeWidth) : -1;
  const medianIdx = hasHistoricalBand ? percentToCellIndex(pace.historicalMedian!, safeWidth) : -1;
  const paceIdx = pace ? percentToCellIndex(pace.elapsedPercent, safeWidth) : -1;

  const cells: BulletRailCell[] = [];
  for (let i = 0; i < safeWidth; i++) {
    const used = i < usedCells;
    const inIqr = hasHistoricalBand && i >= iqrStart && i <= iqrEnd;
    if (i === medianIdx && i === paceIdx) {
      cells.push({ char: "◈", kind: "both", used, inIqr });
    } else if (i === medianIdx) {
      cells.push({ char: "◆", kind: "median", used, inIqr });
    } else if (i === paceIdx) {
      cells.push({ char: "│", kind: "pace", used, inIqr });
    } else if (used) {
      cells.push({ char: "━", kind: "used", used, inIqr });
    } else if (inIqr) {
      cells.push({ char: "▓", kind: "iqr", used, inIqr });
    } else {
      cells.push({ char: "─", kind: "empty", used, inIqr });
    }
  }
  return cells;
}

export function formatPaceCompact(pace: BucketPace, narrow: boolean): string {
  const glyph = pace.signal === "under" ? "▼" : pace.signal === "over" ? "▲" : "·";
  if (narrow) {
    const suffix = pace.baselineKind === "median" ? "m" : "p";
    return `${glyph} ${pace.currentUsedPercent}/${pace.baselinePercent}${suffix}`;
  }
  const used = `${String(pace.currentUsedPercent).padStart(3)}%`;
  const label = pace.baselineKind === "median" ? "med" : "pace";
  return `${glyph} ${used} / ${pace.baselinePercent}% ${label}`;
}

export interface HistoryWarningState {
  writeError: string | null;
  readError: string | null;
}

export function resolveHistoryWarning(
  prev: HistoryWarningState,
  update: { wrote?: boolean; writeError?: string | null; read?: boolean; readError?: string | null },
): HistoryWarningState {
  let writeError = prev.writeError;
  if (update.wrote) {
    writeError =
      update.writeError == null ? null : sanitizeTerminalText(update.writeError, 160) || "history write failed";
  }
  let readError = prev.readError;
  if (update.read) {
    readError =
      update.readError == null ? null : sanitizeTerminalText(update.readError, 160) || "history read failed";
  }
  return { writeError, readError };
}

export function formatHistoryWarning(state: HistoryWarningState): string | null {
  return state.writeError ?? state.readError;
}

export function formatPaceDetail(bucketLabel: string, pace: BucketPace): string {
  const label = sanitizeTerminalText(bucketLabel, 36);
  if (
    pace.baselineKind === "median" &&
    pace.historicalMedian !== null &&
    pace.historicalP25 !== null &&
    pace.historicalP75 !== null &&
    pace.historicalMin !== null &&
    pace.historicalMax !== null
  ) {
    const meanText = pace.historicalMean === null ? "—" : String(pace.historicalMean);
    return `${label}  ${pace.elapsedPercent}% elapsed · p25 ${pace.historicalP25} · med ${pace.historicalMedian} · p75 ${pace.historicalP75} · range ${pace.historicalMin}–${pace.historicalMax} · mean ${meanText} (n=${pace.sampleCount})`;
  }
  return `${label}  ${pace.elapsedPercent}% elapsed · ${pace.currentUsedPercent}% used · pace ${pace.baselinePercent}% (n=${pace.sampleCount}/${MIN_HISTORICAL_SAMPLES})`;
}

function makeInitialSnapshot(
  harness: HarnessConfig,
  available: ReadonlySet<string>,
  nowMs: number,
): HarnessSnapshot {
  const isAvailable = available.has(harness.name);
  return {
    name: harness.name,
    command: harness.command,
    models: harness.models.map(m => ({ ...m })),
    status: isAvailable ? "loading" : "missing",
    source: "none",
    plan: null,
    credits: null,
    buckets: [],
    paces: {},
    localTokens: null,
    lastSuccessAtMs: null,
    lastAttemptAtMs: isAvailable ? nowMs : null,
    error: isAvailable ? null : `${sanitizeTerminalText(harness.command)} not found on PATH`,
    refreshing: isAvailable,
  };
}

export function createInitialState(
  harnesses: readonly HarnessConfig[],
  available: ReadonlySet<string>,
  nowMs: number,
): DashboardState {
  return {
    harnesses: harnesses.map(h => makeInitialSnapshot(h, available, nowMs)),
    selectedIndex: 0,
    expanded: {},
    nowMs,
    configWarning: null,
    historyWarning: null,
    syncWarning: null,
  };
}

export function mergeHarnessUpdate(prev: HarnessSnapshot, next: HarnessSnapshot): HarnessSnapshot {
  const sanitizedError = next.error === null ? null : sanitizeTerminalText(next.error, 200);
  const hadPriorSuccess = prev.lastSuccessAtMs !== null && prev.buckets.length > 0;
  const shouldPreservePriorAsStale =
    hadPriorSuccess &&
    (next.status === "error" ||
      (next.status === "cached" && next.buckets.length === 0) ||
      (next.status === "cached" &&
        prev.source === "live" &&
        (next.lastSuccessAtMs === null || next.lastSuccessAtMs <= prev.lastSuccessAtMs!)));

  if (shouldPreservePriorAsStale) {
    return {
      ...prev,
      command: next.command,
      models: next.models.map(m => ({ ...m })),
      status: "stale",
      localTokens: next.localTokens ?? prev.localTokens,
      lastAttemptAtMs: next.lastAttemptAtMs,
      retryAtMs: next.retryAtMs,
      error: sanitizedError,
      refreshing: false,
    };
  }

  return {
    ...next,
    models: next.models.map(m => ({ ...m })),
    buckets: next.buckets.map(b => ({ ...b })),
    paces: next.paces ? { ...next.paces } : prev.paces ? { ...prev.paces } : {},
    localTokens: next.localTokens ?? prev.localTokens,
    plan: next.plan ?? (next.status === "cached" ? prev.plan : next.plan),
    credits: next.credits ?? (next.status === "cached" ? prev.credits : next.credits),
    error: sanitizedError,
    refreshing: false,
    inactive: prev.inactive,
  };
}

function clampIndex(index: number, length: number): number {
  if (length <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(length - 1, index));
}

export function updateDashboard(state: DashboardState, action: DashboardAction): DashboardState {
  switch (action.type) {
    case "move":
      return {
        ...state,
        selectedIndex: clampIndex(state.selectedIndex + action.delta, state.harnesses.length),
      };

    case "toggleExpand": {
      const selected = state.harnesses[state.selectedIndex];
      if (!selected) {
        return state;
      }
      const nextExpanded = { ...state.expanded, [selected.name]: !state.expanded[selected.name] };
      return { ...state, expanded: nextExpanded };
    }

    case "refreshStart":
      return {
        ...state,
        nowMs: action.nowMs,
        harnesses: state.harnesses.map(h => {
          if (action.harnessName !== undefined && h.name !== action.harnessName) {
            return h;
          }
          if (h.status === "missing" || h.status === "unsupported") {
            return h;
          }
          return { ...h, refreshing: true, lastAttemptAtMs: action.nowMs };
        }),
      };

    case "refreshResult":
      return {
        ...state,
        harnesses: state.harnesses.map(h =>
          h.name === action.snapshot.name ? mergeHarnessUpdate(h, action.snapshot) : h,
        ),
      };

    case "pacesUpdate":
      return {
        ...state,
        harnesses: state.harnesses.map(h =>
          h.name === action.harnessName ? { ...h, paces: { ...action.paces } } : h,
        ),
      };

    case "localTokensResult":
      return {
        ...state,
        nowMs: action.nowMs,
        harnesses: state.harnesses.map(h =>
          h.name === action.harnessName && action.localTokens !== null
            ? { ...h, localTokens: action.localTokens }
            : h,
        ),
      };

    case "activityUpdate":
      return {
        ...state,
        harnesses: state.harnesses.map(h => ({ ...h, inactive: action.inactive.has(h.name) })),
      };

    case "tick":
      return { ...state, nowMs: action.nowMs };

    case "configReload": {
      const prevByName = new Map(state.harnesses.map(h => [h.name, h]));
      const nextHarnesses = action.harnesses.map(cfg => {
        const existing = prevByName.get(cfg.name);
        const isAvailable = action.available.has(cfg.name);
        if (!existing) {
          return makeInitialSnapshot(cfg, action.available, action.nowMs);
        }
        if (!isAvailable) {
          return {
            ...existing,
            command: cfg.command,
            models: cfg.models.map(m => ({ ...m })),
            status: "missing" as const,
            refreshing: false,
            error: `${sanitizeTerminalText(cfg.command)} not found on PATH`,
          };
        }
        return {
          ...existing,
          command: cfg.command,
          models: cfg.models.map(m => ({ ...m })),
          status: existing.status === "missing" ? ("loading" as const) : existing.status,
          error: existing.status === "missing" ? null : existing.error,
        };
      });
      const validNames = new Set(nextHarnesses.map(h => h.name));
      const nextExpanded: Record<string, boolean> = {};
      for (const [key, value] of Object.entries(state.expanded)) {
        if (validNames.has(key)) {
          nextExpanded[key] = value;
        }
      }
      return {
        ...state,
        nowMs: action.nowMs,
        harnesses: nextHarnesses,
        selectedIndex: clampIndex(state.selectedIndex, nextHarnesses.length),
        expanded: nextExpanded,
        configWarning: null,
      };
    }

    case "configWarning":
      return {
        ...state,
        configWarning: action.message === null ? null : sanitizeTerminalText(action.message, 160),
      };

    case "historyWarning":
      return {
        ...state,
        historyWarning: action.message === null ? null : sanitizeTerminalText(action.message, 160),
      };

    case "syncWarning":
      return {
        ...state,
        syncWarning: action.message === null ? null : sanitizeTerminalText(action.message, 160),
      };
  }
}
