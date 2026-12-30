import { join } from "node:path";
import type { HarnessConfig } from "../../agent-launcher/select";
import {
  remainingFromUsedPercent,
  sanitizeTerminalText,
  type HarnessSnapshot,
  type LocalTokenUsage,
  type ModelTokenCount,
  type QuotaBucket,
} from "../model";
import type { DayBounds, FileSystem, HttpClient } from "./types";

export const CLAUDE_HTTP_TIMEOUT_MS = 10_000;
export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const DEFAULT_RATE_LIMIT_DELAY_MS = 5 * 60_000;

function quotaRetryAt(retryAfter: string | null | undefined, nowMs: number): number {
  const value = retryAfter?.trim() ?? "";
  const deadline = /^\d+$/.test(value) ? nowMs + Number(value) * 1_000 : Date.parse(value);
  return deadline > nowMs && Number.isSafeInteger(deadline)
    ? deadline
    : nowMs + DEFAULT_RATE_LIMIT_DELAY_MS;
}

export interface ClaudeCredential {
  accessToken: string;
  expiresAtMs: number | null;
  subscriptionType: string | null;
}

export interface ClaudeCredentialStore {
  read(): Promise<ClaudeCredential | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function sanitizeAndRedact(raw: string, secret: string, maxLength: number): string {
  const sanitized = sanitizeTerminalText(raw);
  const redacted = secret ? sanitized.split(secret).join("[redacted]") : sanitized;
  return sanitizeTerminalText(redacted, maxLength);
}

export function parseClaudeCredentialsJson(rawJson: string): ClaudeCredential | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.claudeAiOauth)) {
    return null;
  }
  const oauth = parsed.claudeAiOauth;
  if (typeof oauth.accessToken !== "string" || oauth.accessToken.trim().length === 0) {
    return null;
  }
  const expiresAtMs =
    typeof oauth.expiresAt === "number" && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : null;
  const subscriptionType =
    typeof oauth.subscriptionType === "string" && oauth.subscriptionType.trim().length > 0
      ? sanitizeTerminalText(oauth.subscriptionType, 32)
      : null;

  return {
    accessToken: oauth.accessToken.trim(),
    expiresAtMs,
    subscriptionType,
  };
}

interface ClaudeWindowSpec {
  key: string;
  label: string;
  window: "5h" | "weekly";
  primary: boolean;
}

const CLAUDE_WINDOWS: readonly ClaudeWindowSpec[] = [
  { key: "five_hour", label: "5h", window: "5h", primary: true },
  { key: "seven_day", label: "7d", window: "weekly", primary: true },
  { key: "seven_day_opus", label: "7d opus", window: "weekly", primary: false },
  { key: "seven_day_sonnet", label: "7d sonnet", window: "weekly", primary: false },
  { key: "seven_day_oauth_apps", label: "7d apps", window: "weekly", primary: false },
  { key: "seven_day_cowork", label: "7d cowork", window: "weekly", primary: false },
];

/** Formats an amount given in minor units, such as cents. Returns null for unexpected input. */
function formatMoney(minorUnits: unknown, currency: unknown, exponent: unknown): string | null {
  if (typeof minorUnits !== "number" || !Number.isFinite(minorUnits)) return null;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return null;
  if (typeof exponent !== "number" || !Number.isInteger(exponent) || exponent < 0) return null;
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(minorUnits / 10 ** exponent);
}

function parseCredits(raw: Record<string, unknown>): { credits: string | null; creditsDetail: string | null } {
  const extra = raw.extra_usage;
  if (!isRecord(extra)) {
    return { credits: null, creditsDetail: null };
  }

  const used = formatMoney(extra.used_credits, extra.currency, extra.decimal_places);
  const cap = formatMoney(extra.monthly_limit, extra.currency, extra.decimal_places);
  const spent = used === null ? null : cap === null ? `${used} spent` : `${used} of ${cap} cap spent`;

  const balance = isRecord(raw.spend) && isRecord(raw.spend.balance) ? raw.spend.balance : null;
  const left = balance && formatMoney(balance.amount_minor, balance.currency, balance.exponent);
  if (extra.disabled_reason === "out_of_credits" || (left && balance?.amount_minor === 0)) {
    return { credits: "none left", creditsDetail: spent };
  }
  if (left) {
    return { credits: `${left} left`, creditsDetail: spent };
  }
  // Without a balance, show spending. The cap alone would read as money available.
  return { credits: extra.is_enabled === true ? spent : null, creditsDetail: null };
}

export function parseClaudeOAuthUsage(raw: unknown): {
  buckets: QuotaBucket[];
  credits: string | null;
  creditsDetail: string | null;
} {
  if (!isRecord(raw)) {
    throw new Error("invalid claude usage response");
  }

  const buckets: QuotaBucket[] = [];
  for (const spec of CLAUDE_WINDOWS) {
    const entry = raw[spec.key];
    if (!isRecord(entry)) continue;
    if (typeof entry.utilization !== "number" || !Number.isFinite(entry.utilization)) continue;
    const resetAt =
      typeof entry.resets_at === "string" && entry.resets_at.trim().length > 0
        ? entry.resets_at.trim()
        : null;
    buckets.push({
      id: spec.key,
      group: "Claude",
      label: spec.label,
      window: spec.window,
      remainingPercent: remainingFromUsedPercent(entry.utilization),
      resetAt,
      primary: spec.primary,
    });
  }

  return { buckets, ...parseCredits(raw) };
}

interface DedupUsageRecord {
  model: string;
  tsMs: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
}

function collectDedupedMessages(
  lines: Iterable<string>,
  dayStartMs: number,
  dayEndMs: number,
  deduped: Map<string, DedupUsageRecord>,
  fallbackCounter: { value: number },
): void {
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry) || entry.type !== "assistant" || !isRecord(entry.message)) {
      continue;
    }

    const tsMs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    if (!Number.isFinite(tsMs) || tsMs < dayStartMs || tsMs >= dayEndMs) {
      continue;
    }

    const msg = entry.message;
    if (!isRecord(msg.usage)) continue;

    const usage = msg.usage;
    const inputTokens = nonNegativeInt(usage.input_tokens);
    const cachedInputTokens = nonNegativeInt(usage.cache_read_input_tokens);
    const cacheWriteTokens = nonNegativeInt(usage.cache_creation_input_tokens);
    const outputTokens = nonNegativeInt(usage.output_tokens);
    const totalTokens = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens;
    if (totalTokens === 0) {
      continue;
    }

    const key =
      typeof msg.id === "string" && msg.id.trim().length > 0
        ? `msg:${msg.id}`
        : typeof entry.requestId === "string" && entry.requestId.trim().length > 0
          ? `req:${entry.requestId}`
          : `anon:${++fallbackCounter.value}`;

    const model =
      typeof msg.model === "string" && msg.model.trim().length > 0
        ? sanitizeTerminalText(msg.model, 48)
        : "unknown";

    const existing = deduped.get(key);
    if (
      existing &&
      (tsMs < existing.tsMs || (tsMs === existing.tsMs && totalTokens < existing.totalTokens))
    ) {
      continue;
    }

    deduped.set(key, {
      model,
      tsMs,
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
      totalTokens,
    });
  }
}

function summarizeDeduped(deduped: ReadonlyMap<string, DedupUsageRecord>, scannedFiles: number): LocalTokenUsage {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  const byModelMap = new Map<string, ModelTokenCount>();

  for (const record of deduped.values()) {
    const total =
      record.inputTokens + record.cachedInputTokens + record.cacheWriteTokens + record.outputTokens;
    inputTokens += record.inputTokens;
    cachedInputTokens += record.cachedInputTokens;
    cacheWriteTokens += record.cacheWriteTokens;
    outputTokens += record.outputTokens;

    const prev = byModelMap.get(record.model);
    if (prev) {
      prev.inputTokens += record.inputTokens;
      prev.cachedInputTokens += record.cachedInputTokens;
      prev.cacheWriteTokens += record.cacheWriteTokens;
      prev.outputTokens += record.outputTokens;
      prev.totalTokens += total;
    } else {
      byModelMap.set(record.model, {
        model: record.model,
        inputTokens: record.inputTokens,
        cachedInputTokens: record.cachedInputTokens,
        cacheWriteTokens: record.cacheWriteTokens,
        outputTokens: record.outputTokens,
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
      cacheWriteTokens,
      outputTokens,
      totalTokens: inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens,
    },
    byModel,
    scannedFiles,
  };
}

export function parseClaudeProjectLines(
  lines: Iterable<string>,
  dayStartMs: number,
  dayEndMs: number,
): LocalTokenUsage {
  const deduped = new Map<string, DedupUsageRecord>();
  const counter = { value: 0 };
  collectDedupedMessages(lines, dayStartMs, dayEndMs, deduped, counter);
  return summarizeDeduped(deduped, 0);
}

export async function collectClaudeLocal(deps: {
  fs: FileSystem;
  claudeConfigDir: string;
  now: () => number;
  dayBounds: (nowMs: number) => DayBounds;
}): Promise<LocalTokenUsage | null> {
  try {
    const projectsDir = join(deps.claudeConfigDir, "projects");
    const files = await deps.fs.listFiles(projectsDir, ".jsonl");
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

    const deduped = new Map<string, DedupUsageRecord>();
    const counter = { value: 0 };
    let scannedFiles = 0;
    for (const file of todayFiles) {
      const text = await deps.fs.readText(file.path);
      if (text === null) continue;
      scannedFiles++;
      collectDedupedMessages(text.split("\n"), startMs, endMs, deduped, counter);
    }

    return summarizeDeduped(deduped, scannedFiles);
  } catch {
    return null;
  }
}

export async function collectClaude(
  harness: HarnessConfig,
  deps: {
    http: HttpClient;
    credentials: ClaudeCredentialStore;
    fs: FileSystem;
    claudeConfigDir: string;
    now: () => number;
    dayBounds: (nowMs: number) => DayBounds;
  },
): Promise<HarnessSnapshot> {
  const attemptAt = deps.now();
  const [credOutcome, localTokens] = await Promise.all([
    deps.credentials
      .read()
      .then(cred => ({ ok: true as const, cred }))
      .catch(error => ({ ok: false as const, error })),
    collectClaudeLocal({
      fs: deps.fs,
      claudeConfigDir: deps.claudeConfigDir,
      now: deps.now,
      dayBounds: deps.dayBounds,
    }),
  ]);

  const hasLocalActivity = localTokens !== null && localTokens.today.totalTokens > 0;

  if (!credOutcome.ok) {
    const detail = sanitizeTerminalText(
      credOutcome.error instanceof Error ? credOutcome.error.message : String(credOutcome.error),
      160,
    );
    return {
      name: harness.name,
      command: harness.command,
      models: harness.models,
      status: hasLocalActivity ? "cached" : "error",
      source: hasLocalActivity ? "local-cache" : "none",
      plan: null,
      credits: null,
      buckets: [],
      localTokens,
      lastSuccessAtMs: null,
      lastAttemptAtMs: deps.now(),
      error: detail || "could not read credentials",
      refreshing: false,
    };
  }

  const cred = credOutcome.cred;
  if (!cred) {
    return {
      name: harness.name,
      command: harness.command,
      models: harness.models,
      status: hasLocalActivity ? "cached" : "error",
      source: hasLocalActivity ? "local-cache" : "none",
      plan: null,
      credits: null,
      buckets: [],
      localTokens,
      lastSuccessAtMs: null,
      lastAttemptAtMs: deps.now(),
      error: "credentials missing (run claude login)",
      refreshing: false,
    };
  }

  if (cred.expiresAtMs !== null && cred.expiresAtMs <= attemptAt) {
    return {
      name: harness.name,
      command: harness.command,
      models: harness.models,
      status: hasLocalActivity ? "cached" : "error",
      source: hasLocalActivity ? "local-cache" : "none",
      plan: cred.subscriptionType,
      credits: null,
      buckets: [],
      localTokens,
      lastSuccessAtMs: null,
      lastAttemptAtMs: deps.now(),
      error: "credentials expired (run claude to refresh)",
      refreshing: false,
    };
  }

  try {
    const response = await deps.http.get(
      CLAUDE_USAGE_URL,
      {
        Authorization: `Bearer ${cred.accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
      CLAUDE_HTTP_TIMEOUT_MS,
    );

    if (!response.ok) {
      const finishedAt = deps.now();
      const safeBody = sanitizeAndRedact(response.body, cred.accessToken, 120);
      const detail = safeBody ? `HTTP ${response.status}: ${safeBody}` : `HTTP ${response.status}`;
      return {
        name: harness.name,
        command: harness.command,
        models: harness.models,
        status: "error",
        source: "none",
        plan: cred.subscriptionType,
        credits: null,
        buckets: [],
        localTokens,
        lastSuccessAtMs: null,
        lastAttemptAtMs: finishedAt,
        retryAtMs: response.status === 429 ? quotaRetryAt(response.retryAfter, finishedAt) : undefined,
        error: response.status === 429 ? "Quota lookup rate limited (HTTP 429)" : detail,
        refreshing: false,
      };
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(response.body);
    } catch (error) {
      const detail = sanitizeAndRedact(
        error instanceof Error ? error.message : String(error),
        cred.accessToken,
        120,
      );
      return {
        name: harness.name,
        command: harness.command,
        models: harness.models,
        status: "error",
        source: "none",
        plan: cred.subscriptionType,
        credits: null,
        buckets: [],
        localTokens,
        lastSuccessAtMs: null,
        lastAttemptAtMs: deps.now(),
        error: `invalid claude usage JSON: ${detail}`,
        refreshing: false,
      };
    }

    const parsed = parseClaudeOAuthUsage(parsedBody);
    const finishedAt = deps.now();
    return {
      name: harness.name,
      command: harness.command,
      models: harness.models,
      status: "live",
      source: "live",
      plan: cred.subscriptionType,
      credits: parsed.credits,
      creditsDetail: parsed.creditsDetail,
      buckets: parsed.buckets,
      localTokens,
      lastSuccessAtMs: finishedAt,
      lastAttemptAtMs: finishedAt,
      error: null,
      refreshing: false,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const safeMsg = sanitizeAndRedact(rawMsg, cred.accessToken, 160);
    return {
      name: harness.name,
      command: harness.command,
      models: harness.models,
      status: "error",
      source: "none",
      plan: cred.subscriptionType,
      credits: null,
      buckets: [],
      localTokens,
      lastSuccessAtMs: null,
      lastAttemptAtMs: deps.now(),
      error: safeMsg || "claude usage request failed",
      refreshing: false,
    };
  }
}
