import { join } from "node:path";
import type { HarnessConfig } from "../../agent-launcher/select";
import {
  remainingFromUsedPercent,
  sanitizeTerminalText,
  type HarnessSnapshot,
  type LocalTokenUsage,
  type QuotaBucket,
  type QuotaWindow,
} from "../model";
import type { DayBounds, FileSystem, ProcessRunner } from "./types";

export const CODEX_RPC_TIMEOUT_MS = 10_000;

const CODEX_RPC_STDIN = [
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "tokens", version: "0.1.0" } },
  }),
  JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }),
  JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: null }),
  "",
].join("\n");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function unixSecondsToIso(value: unknown): string | null {
  const secs = finiteNumber(value);
  if (secs === null || secs <= 0) {
    return null;
  }
  const date = new Date(secs * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function inferWindow(minutes: number | null, slot: "primary" | "secondary"): { window: QuotaWindow; label: string } {
  if (minutes !== null) {
    if (minutes <= 360) {
      const hours = Math.round(minutes / 60);
      return { window: "5h", label: hours === 5 ? "5h" : `${hours}h` };
    }
    if (minutes >= 1440) {
      const days = Math.round(minutes / 1440);
      return { window: "weekly", label: `${days}d` };
    }
    return { window: `${minutes}m`, label: `${minutes}m` };
  }
  return slot === "primary"
    ? { window: "5h", label: "5h" }
    : { window: "weekly", label: "7d" };
}

function formatCredits(rawCredits: unknown): string | null {
  if (!isRecord(rawCredits)) {
    return null;
  }
  if (rawCredits.unlimited === true) {
    return "unlimited";
  }
  const hasCredits = rawCredits.hasCredits ?? rawCredits.has_credits;
  if (hasCredits === false) {
    return "none left";
  }
  const balance = typeof rawCredits.balance === "string" ? Number.parseFloat(rawCredits.balance) : rawCredits.balance;
  if (typeof balance !== "number" || !Number.isFinite(balance)) {
    return null;
  }
  // Truncate so the display never promises more than is left.
  const format = new Intl.NumberFormat("en-US", {
    maximumFractionDigits: balance < 100 ? 2 : 0,
    roundingMode: "trunc",
  } as Intl.NumberFormatOptions);
  return balance > 0 ? `${format.format(balance)} left` : "none left";
}

function parseSnapshotObject(
  snapshot: Record<string, unknown>,
  defaultGroup: string,
  primaryGroup: boolean,
): { buckets: QuotaBucket[]; plan: string | null; credits: string | null } {
  const rawGroup = snapshot.limitName ?? snapshot.limit_name ?? snapshot.limitId ?? snapshot.limit_id;
  const group =
    typeof rawGroup === "string" && rawGroup.trim().length > 0
      ? sanitizeTerminalText(rawGroup, 36)
      : defaultGroup;
  const rawPlan = snapshot.planType ?? snapshot.plan_type;
  const plan =
    typeof rawPlan === "string" && rawPlan.trim().length > 0 && rawPlan !== "unknown"
      ? sanitizeTerminalText(rawPlan, 24)
      : null;
  const credits = formatCredits(snapshot.credits);

  const buckets: QuotaBucket[] = [];
  for (const slot of ["primary", "secondary"] as const) {
    const win = snapshot[slot];
    if (!isRecord(win)) {
      continue;
    }
    const used = finiteNumber(win.usedPercent ?? win.used_percent);
    if (used === null) {
      continue;
    }
    const minutes = finiteNumber(win.windowDurationMins ?? win.window_minutes);
    const { window, label } = inferWindow(minutes, slot);
    const resetAt = unixSecondsToIso(win.resetsAt ?? win.resets_at);
    buckets.push({
      id: `${group}:${slot}`,
      group,
      label,
      window,
      remainingPercent: remainingFromUsedPercent(used),
      resetAt,
      primary: primaryGroup,
    });
  }

  return { buckets, plan, credits };
}

export function parseCodexRateLimits(raw: unknown): {
  buckets: QuotaBucket[];
  plan: string | null;
  credits: string | null;
} {
  if (!isRecord(raw)) {
    throw new Error("invalid codex rate limits payload");
  }

  const primaryRoot = isRecord(raw.rateLimits)
    ? raw.rateLimits
    : isRecord(raw.rate_limits)
      ? raw.rate_limits
      : raw;

  const parsedPrimary = parseSnapshotObject(primaryRoot, "codex", true);
  const buckets = [...parsedPrimary.buckets];
  let plan = parsedPrimary.plan;
  let credits = parsedPrimary.credits;

  const byId = raw.rateLimitsByLimitId;
  if (isRecord(byId)) {
    const primaryLimitId =
      typeof primaryRoot.limitId === "string"
        ? primaryRoot.limitId
        : typeof primaryRoot.limit_id === "string"
          ? primaryRoot.limit_id
          : null;
    for (const [limitId, extra] of Object.entries(byId)) {
      if (!isRecord(extra) || limitId === primaryLimitId) {
        continue;
      }
      const parsedExtra = parseSnapshotObject(extra, sanitizeTerminalText(limitId, 36), false);
      buckets.push(...parsedExtra.buckets);
      plan ??= parsedExtra.plan;
      credits ??= parsedExtra.credits;
    }
  }

  return { buckets, plan, credits };
}

export function parseCodexSessionLines(
  lines: Iterable<string>,
  dayStartMs: number,
  dayEndMs: number,
): {
  localTokens: LocalTokenUsage;
  latestRateLimits: unknown | null;
  latestRateLimitsAtMs: number | null;
} {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let latestRateLimits: unknown | null = null;
  let latestRateLimitsAtMs: number | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry) || entry.type !== "event_msg" || !isRecord(entry.payload)) {
      continue;
    }
    if (entry.payload.type !== "token_count") {
      continue;
    }

    const tsMs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    const hasTs = Number.isFinite(tsMs);

    if (isRecord(entry.payload.rate_limits)) {
      if (latestRateLimits === null || (hasTs && (latestRateLimitsAtMs === null || tsMs >= latestRateLimitsAtMs))) {
        latestRateLimits = entry.payload.rate_limits;
        latestRateLimitsAtMs = hasTs ? tsMs : latestRateLimitsAtMs;
      }
    }

    if (hasTs && tsMs >= dayStartMs && tsMs < dayEndMs && isRecord(entry.payload.info)) {
      const last = entry.payload.info.last_token_usage;
      if (isRecord(last)) {
        const inp = nonNegativeInt(last.input_tokens);
        const cached = nonNegativeInt(last.cached_input_tokens);
        const write = nonNegativeInt(last.cache_write_input_tokens);
        const out = nonNegativeInt(last.output_tokens);
        const total = nonNegativeInt(last.total_tokens) || inp + out;
        inputTokens += inp;
        cachedInputTokens += cached;
        cacheWriteTokens += write;
        outputTokens += out;
        totalTokens += total;
      }
    }
  }

  return {
    localTokens: {
      today: {
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        outputTokens,
        totalTokens,
      },
      byModel: [],
      scannedFiles: 0,
    },
    latestRateLimits,
    latestRateLimitsAtMs,
  };
}

async function scanCodexSessions(deps: {
  fs: FileSystem;
  codexHome: string;
  now: () => number;
  dayBounds: (nowMs: number) => DayBounds;
}): Promise<{
  localTokens: LocalTokenUsage | null;
  latestRateLimits: unknown | null;
  latestRateLimitsAtMs: number | null;
}> {
  const sessionsDir = join(deps.codexHome, "sessions");
  const files = await deps.fs.listFiles(sessionsDir, ".jsonl");
  if (files.length === 0) {
    return { localTokens: null, latestRateLimits: null, latestRateLimitsAtMs: null };
  }

  const { startMs, endMs } = deps.dayBounds(deps.now());
  const sortedDesc = [...files].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const todayFiles = sortedDesc.filter(f => f.mtimeMs >= startMs);
  const filesToRead = todayFiles.length > 0 ? todayFiles : sortedDesc.slice(0, 1);

  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let latestRateLimits: unknown | null = null;
  let latestRateLimitsAtMs: number | null = null;
  let scannedFiles = 0;

  for (const file of filesToRead) {
    const text = await deps.fs.readText(file.path);
    if (text === null) continue;
    scannedFiles++;
    const parsed = parseCodexSessionLines(text.split("\n"), startMs, endMs);
    inputTokens += parsed.localTokens.today.inputTokens;
    cachedInputTokens += parsed.localTokens.today.cachedInputTokens;
    cacheWriteTokens += parsed.localTokens.today.cacheWriteTokens;
    outputTokens += parsed.localTokens.today.outputTokens;
    totalTokens += parsed.localTokens.today.totalTokens;

    if (
      parsed.latestRateLimits !== null &&
      (latestRateLimits === null ||
        (parsed.latestRateLimitsAtMs !== null &&
          (latestRateLimitsAtMs === null || parsed.latestRateLimitsAtMs > latestRateLimitsAtMs)))
    ) {
      latestRateLimits = parsed.latestRateLimits;
      latestRateLimitsAtMs = parsed.latestRateLimitsAtMs;
    }
  }

  const localTokens: LocalTokenUsage | null =
    scannedFiles > 0
      ? {
          today: {
            inputTokens,
            cachedInputTokens,
            cacheWriteTokens,
            outputTokens,
            totalTokens,
          },
          byModel: [],
          scannedFiles,
        }
      : null;

  return { localTokens, latestRateLimits, latestRateLimitsAtMs };
}

export async function collectCodexLocal(deps: {
  fs: FileSystem;
  codexHome: string;
  now: () => number;
  dayBounds: (nowMs: number) => DayBounds;
}): Promise<LocalTokenUsage | null> {
  try {
    const scanned = await scanCodexSessions(deps);
    return scanned.localTokens;
  } catch {
    return null;
  }
}

function isRateLimitsRpcResponseLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  try {
    const msg: unknown = JSON.parse(trimmed);
    return isRecord(msg) && msg.id === 2;
  } catch {
    return false;
  }
}

function extractRpcResult(stdout: string): unknown {
  for (const rawLine of stdout.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(msg) || msg.id !== 2) continue;
    if (isRecord(msg.error)) {
      const errMsg = typeof msg.error.message === "string" ? msg.error.message : "RPC error";
      throw new Error(sanitizeTerminalText(errMsg, 160));
    }
    if ("result" in msg) {
      return msg.result;
    }
  }
  throw new Error("codex app-server returned no rateLimits response");
}

export async function collectCodex(
  harness: HarnessConfig,
  deps: {
    runner: ProcessRunner;
    fs: FileSystem;
    codexHome: string;
    now: () => number;
    dayBounds: (nowMs: number) => DayBounds;
  },
): Promise<HarnessSnapshot> {
  const attemptAt = deps.now();
  const [rpcOutcome, localScan] = await Promise.all([
    deps.runner
      .run({
        argv: [harness.command, "app-server"],
        stdin: CODEX_RPC_STDIN,
        timeoutMs: CODEX_RPC_TIMEOUT_MS,
        stopOnStdoutLine: isRateLimitsRpcResponseLine,
      })
      .then(result => ({ ok: true as const, result }))
      .catch(error => ({ ok: false as const, error })),
    scanCodexSessions(deps).catch(() => ({
      localTokens: null,
      latestRateLimits: null,
      latestRateLimitsAtMs: null,
    })),
  ]);

  let rpcError: string | null = null;
  if (rpcOutcome.ok) {
    const res = rpcOutcome.result;
    if (res.timedOut) {
      rpcError = `codex app-server timed out after ${Math.round(CODEX_RPC_TIMEOUT_MS / 1000)}s`;
    } else {
      try {
        const rpcResult = extractRpcResult(res.stdout);
        const parsed = parseCodexRateLimits(rpcResult);
        const finishedAt = deps.now();
        return {
          name: harness.name,
          command: harness.command,
          models: harness.models,
          status: "live",
          source: "live",
          plan: parsed.plan,
          credits: parsed.credits,
          buckets: parsed.buckets,
          localTokens: localScan.localTokens,
          lastSuccessAtMs: finishedAt,
          lastAttemptAtMs: finishedAt,
          error: null,
          refreshing: false,
        };
      } catch (error) {
        const stderrDetail = sanitizeTerminalText(res.stderr, 120);
        const parseDetail = sanitizeTerminalText(error instanceof Error ? error.message : String(error), 120);
        rpcError =
          res.exitCode !== 0 && stderrDetail
            ? `codex app-server failed: ${stderrDetail}`
            : parseDetail;
      }
    }
  } else {
    rpcError = sanitizeTerminalText(
      rpcOutcome.error instanceof Error ? rpcOutcome.error.message : String(rpcOutcome.error),
      160,
    );
  }

  if (localScan.latestRateLimits !== null) {
    try {
      const parsed = parseCodexRateLimits(localScan.latestRateLimits);
      return {
        name: harness.name,
        command: harness.command,
        models: harness.models,
        status: "cached",
        source: "local-cache",
        plan: parsed.plan,
        credits: parsed.credits,
        buckets: parsed.buckets,
        localTokens: localScan.localTokens,
        lastSuccessAtMs: localScan.latestRateLimitsAtMs ?? attemptAt,
        lastAttemptAtMs: deps.now(),
        error: rpcError ? `live query failed (${rpcError}); showing last session` : null,
        refreshing: false,
      };
    } catch {
      // Fall through to error snapshot if cached rate_limits is malformed.
    }
  }

  return {
    name: harness.name,
    command: harness.command,
    models: harness.models,
    status: "error",
    source: "none",
    plan: null,
    credits: null,
    buckets: [],
    localTokens: localScan.localTokens,
    lastSuccessAtMs: null,
    lastAttemptAtMs: deps.now(),
    error: rpcError ?? "codex quota unavailable",
    refreshing: false,
  };
}
