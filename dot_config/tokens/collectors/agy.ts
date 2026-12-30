import { basename, join } from "node:path";
import type { HarnessConfig, ModelConfig } from "../../agent-launcher/select";
import {
  remainingFromFraction,
  sanitizeTerminalText,
  type HarnessSnapshot,
  type LocalTokenUsage,
  type ModelTokenCount,
  type QuotaBucket,
} from "../model";
import type { DayBounds, FileSystem, ProcessRunner } from "./types";

export const AGY_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function windowLabel(window: string, fallbackName: string): string {
  if (window === "5h") {
    return "5h";
  }
  if (window === "weekly") {
    return "7d";
  }
  return sanitizeTerminalText(fallbackName || window, 24) || "quota";
}

function matchPrimaryGroupIndex(groups: readonly string[], configuredModels: readonly ModelConfig[]): number {
  if (groups.length === 0) {
    return -1;
  }
  const names = configuredModels.map(m => m.name.toLowerCase());
  const prefersGemini = names.some(n => n.includes("gemini") || n.includes("neon") || n.includes("carbon") || n.includes("helium") || n.includes("hydrogen"));
  const prefersThirdParty = names.some(n => n.includes("claude") || n.includes("gpt") || n.includes("opus") || n.includes("sonnet"));

  if (prefersGemini && !prefersThirdParty) {
    const idx = groups.findIndex(g => /gemini/i.test(g));
    if (idx >= 0) return idx;
  }
  if (prefersThirdParty && !prefersGemini) {
    const idx = groups.findIndex(g => /claude|gpt/i.test(g));
    if (idx >= 0) return idx;
  }
  return 0;
}

export function parseAgyUsage(stdout: string, configuredModels: readonly ModelConfig[]): QuotaBucket[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid agy usage JSON: ${detail}`);
  }

  if (!isRecord(parsed)) {
    throw new Error("invalid agy usage payload: expected object");
  }
  if (parsed.status !== "SUCCESS") {
    const status = typeof parsed.status === "string" ? sanitizeTerminalText(parsed.status, 40) : "unknown";
    throw new Error(`agy usage returned status ${status}`);
  }

  const command = parsed.command;
  const data = isRecord(command) ? command.data : undefined;
  const rawGroups = isRecord(data) ? data.groups : undefined;
  if (!Array.isArray(rawGroups)) {
    throw new Error("invalid agy usage payload: missing command.data.groups");
  }

  const groupNames = rawGroups.map((g, idx) =>
    isRecord(g) && typeof g.name === "string" && g.name.trim().length > 0
      ? sanitizeTerminalText(g.name, 48)
      : `group-${idx + 1}`,
  );
  const primaryGroupIndex = matchPrimaryGroupIndex(groupNames, configuredModels);

  const buckets: QuotaBucket[] = [];
  for (let gi = 0; gi < rawGroups.length; gi++) {
    const rawGroup = rawGroups[gi];
    if (!isRecord(rawGroup) || !Array.isArray(rawGroup.buckets)) {
      continue;
    }
    const groupName = groupNames[gi]!;
    const isPrimaryGroup = gi === primaryGroupIndex;
    const groupBuckets: QuotaBucket[] = [];

    for (const rawBucket of rawGroup.buckets) {
      if (!isRecord(rawBucket)) continue;
      if (typeof rawBucket.remaining_fraction !== "number" || !Number.isFinite(rawBucket.remaining_fraction)) {
        continue;
      }
      const id =
        typeof rawBucket.id === "string" && rawBucket.id.trim().length > 0
          ? sanitizeTerminalText(rawBucket.id, 48)
          : `${groupName}-${groupBuckets.length + 1}`;
      const window =
        typeof rawBucket.window === "string" && rawBucket.window.trim().length > 0
          ? sanitizeTerminalText(rawBucket.window, 24)
          : "quota";
      const rawName = typeof rawBucket.name === "string" ? rawBucket.name : window;
      const resetAt =
        typeof rawBucket.reset_time === "string" && rawBucket.reset_time.trim().length > 0
          ? rawBucket.reset_time.trim()
          : null;

      groupBuckets.push({
        id,
        group: groupName,
        label: windowLabel(window, rawName),
        window,
        remainingPercent: remainingFromFraction(rawBucket.remaining_fraction),
        resetAt,
        primary: isPrimaryGroup,
      });
    }

    // Order 5h before weekly within each group for consistent scan order.
    groupBuckets.sort((a, b) => {
      const rank = (w: string) => (w === "5h" ? 0 : w === "weekly" ? 1 : 2);
      return rank(a.window) - rank(b.window);
    });
    buckets.push(...groupBuckets);
  }

  return buckets;
}

export function parseAgyTranscriptLines(
  lines: Iterable<string>,
  dayStartMs: number,
  dayEndMs: number,
): LocalTokenUsage {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  const byModelMap = new Map<string, ModelTokenCount>();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry) || entry.source !== "MODEL") continue;
    const tsMs = typeof entry.created_at === "string" ? Date.parse(entry.created_at) : Number.NaN;
    if (!Number.isFinite(tsMs) || tsMs < dayStartMs || tsMs >= dayEndMs) continue;

    const inp = nonNegativeInt(entry.input_tokens);
    const cached = nonNegativeInt(entry.cache_read_tokens);
    const out = nonNegativeInt(entry.output_tokens);
    const total = inp + cached + out;
    if (total === 0) continue;

    inputTokens += inp;
    cachedInputTokens += cached;
    outputTokens += out;

    const model =
      typeof entry.model === "string" && entry.model.trim().length > 0
        ? sanitizeTerminalText(entry.model, 48)
        : "unknown";
    const prev = byModelMap.get(model);
    if (prev) {
      prev.inputTokens += inp;
      prev.cachedInputTokens += cached;
      prev.outputTokens += out;
      prev.totalTokens += total;
    } else {
      byModelMap.set(model, {
        model,
        inputTokens: inp,
        cachedInputTokens: cached,
        cacheWriteTokens: 0,
        outputTokens: out,
        totalTokens: total,
      });
    }
  }

  const byModel = [...byModelMap.values()].sort(
    (a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model),
  );

  return {
    today: {
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens: 0,
      outputTokens,
      totalTokens: inputTokens + cachedInputTokens + outputTokens,
    },
    byModel,
    scannedFiles: 0,
  };
}

export async function collectAgyLocal(deps: {
  fs: FileSystem;
  agyDataDir: string;
  now: () => number;
  dayBounds: (nowMs: number) => DayBounds;
}): Promise<LocalTokenUsage | null> {
  try {
    const brainDir = join(deps.agyDataDir, "brain");
    const files = (await deps.fs.listFiles(brainDir, "transcript.jsonl")).filter(
      f => basename(f.path) === "transcript.jsonl",
    );
    if (files.length === 0) {
      return null;
    }
    const { startMs, endMs } = deps.dayBounds(deps.now());
    const todayFiles = files.filter(f => f.mtimeMs >= startMs);
    if (todayFiles.length === 0) {
      return {
        today: {
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
        },
        byModel: [],
        scannedFiles: 0,
      };
    }

    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    const byModelMap = new Map<string, ModelTokenCount>();
    let scannedFiles = 0;

    for (const file of todayFiles) {
      const text = await deps.fs.readText(file.path);
      if (text === null) continue;
      scannedFiles++;
      const parsed = parseAgyTranscriptLines(text.split("\n"), startMs, endMs);
      inputTokens += parsed.today.inputTokens;
      cachedInputTokens += parsed.today.cachedInputTokens;
      outputTokens += parsed.today.outputTokens;
      for (const m of parsed.byModel) {
        const prev = byModelMap.get(m.model);
        if (prev) {
          prev.inputTokens += m.inputTokens;
          prev.cachedInputTokens += m.cachedInputTokens;
          prev.outputTokens += m.outputTokens;
          prev.totalTokens += m.totalTokens;
        } else {
          byModelMap.set(m.model, { ...m });
        }
      }
    }

    const byModel = [...byModelMap.values()].sort(
      (a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model),
    );
    return {
      today: {
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens: 0,
        outputTokens,
        totalTokens: inputTokens + cachedInputTokens + outputTokens,
      },
      byModel,
      scannedFiles,
    };
  } catch {
    return null;
  }
}

export async function collectAgy(
  harness: HarnessConfig,
  deps: {
    runner: ProcessRunner;
    now: () => number;
    fs?: FileSystem;
    agyDataDir?: string;
    dayBounds?: (nowMs: number) => DayBounds;
  },
): Promise<HarnessSnapshot> {
  const attemptAt = deps.now();
  const localPromise =
    deps.fs && deps.agyDataDir && deps.dayBounds
      ? collectAgyLocal({
          fs: deps.fs,
          agyDataDir: deps.agyDataDir,
          now: deps.now,
          dayBounds: deps.dayBounds,
        })
      : Promise.resolve(null);

  try {
    const [result, localTokens] = await Promise.all([
      deps.runner.run({
        argv: [harness.command, "usage", "--json"],
        timeoutMs: AGY_TIMEOUT_MS,
      }),
      localPromise,
    ]);
    if (result.timedOut) {
      return {
        name: harness.name,
        command: harness.command,
        models: harness.models,
        status: "error",
        source: "none",
        plan: null,
        credits: null,
        buckets: [],
        localTokens,
        lastSuccessAtMs: null,
        lastAttemptAtMs: attemptAt,
        error: `agy usage timed out after ${Math.round(AGY_TIMEOUT_MS / 1000)}s`,
        refreshing: false,
      };
    }
    if (result.exitCode !== 0) {
      const detail = sanitizeTerminalText(result.stderr || result.stdout, 160);
      return {
        name: harness.name,
        command: harness.command,
        models: harness.models,
        status: "error",
        source: "none",
        plan: null,
        credits: null,
        buckets: [],
        localTokens,
        lastSuccessAtMs: null,
        lastAttemptAtMs: attemptAt,
        error: detail ? `agy usage failed: ${detail}` : `agy usage exited with code ${result.exitCode ?? "?"}`,
        refreshing: false,
      };
    }

    const buckets = parseAgyUsage(result.stdout, harness.models);
    const finishedAt = deps.now();
    return {
      name: harness.name,
      command: harness.command,
      models: harness.models,
      status: "live",
      source: "live",
      plan: null,
      credits: null,
      buckets,
      localTokens,
      lastSuccessAtMs: finishedAt,
      lastAttemptAtMs: finishedAt,
      error: null,
      refreshing: false,
    };
  } catch (error) {
    const localTokens = await localPromise.catch(() => null);
    const detail = sanitizeTerminalText(error instanceof Error ? error.message : String(error), 160);
    return {
      name: harness.name,
      command: harness.command,
      models: harness.models,
      status: "error",
      source: "none",
      plan: null,
      credits: null,
      buckets: [],
      localTokens,
      lastSuccessAtMs: null,
      lastAttemptAtMs: attemptAt,
      error: detail || "agy usage failed",
      refreshing: false,
    };
  }
}
