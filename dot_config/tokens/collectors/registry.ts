import { basename } from "node:path";
import type { HarnessConfig } from "../../agent-launcher/select";
import { sanitizeTerminalText, type HarnessSnapshot, type LocalTokenUsage } from "../model";
import { collectAgy, collectAgyLocal } from "./agy";
import { collectClaude, collectClaudeLocal, type ClaudeCredentialStore } from "./claude";
import { collectCodex, collectCodexLocal } from "./codex";
import type { DayBounds, FileSystem, HttpClient, ProcessRunner } from "./types";

export type CollectorKind = "agy" | "claude" | "codex" | "unsupported";

export interface CollectorContext {
  runner: ProcessRunner;
  http: HttpClient;
  claudeCredentials: ClaudeCredentialStore;
  fs: FileSystem;
  which: (command: string) => string | null;
  claudeConfigDir: string;
  codexHome: string;
  agyDataDir?: string;
  now: () => number;
  dayBounds: (nowMs: number) => DayBounds;
}

export function collectorKindOf(name: string): CollectorKind {
  switch (name.toLowerCase()) {
    case "agy":
    case "antigravity":
      return "agy";
    case "claude":
    case "claude-code":
      return "claude";
    case "codex":
      return "codex";
    default:
      return "unsupported";
  }
}

export function resolveCollectorKind(harness: HarnessConfig): CollectorKind {
  const byName = collectorKindOf(harness.name);
  return byName === "unsupported" ? collectorKindOf(basename(harness.command)) : byName;
}

export async function collectHarness(
  harness: HarnessConfig,
  ctx: CollectorContext,
): Promise<HarnessSnapshot> {
  const nowMs = ctx.now();
  if (ctx.which(harness.command) === null) {
    return {
      name: harness.name,
      command: harness.command,
      models: harness.models,
      status: "missing",
      source: "none",
      plan: null,
      credits: null,
      buckets: [],
      localTokens: null,
      lastSuccessAtMs: null,
      lastAttemptAtMs: nowMs,
      error: `${sanitizeTerminalText(harness.command)} not found on PATH`,
      refreshing: false,
    };
  }

  switch (resolveCollectorKind(harness)) {
    case "agy":
      return collectAgy(harness, {
        runner: ctx.runner,
        now: ctx.now,
        fs: ctx.fs,
        agyDataDir: ctx.agyDataDir,
        dayBounds: ctx.dayBounds,
      });
    case "claude":
      return collectClaude(harness, {
        http: ctx.http,
        credentials: ctx.claudeCredentials,
        fs: ctx.fs,
        claudeConfigDir: ctx.claudeConfigDir,
        now: ctx.now,
        dayBounds: ctx.dayBounds,
      });
    case "codex":
      return collectCodex(harness, {
        runner: ctx.runner,
        fs: ctx.fs,
        codexHome: ctx.codexHome,
        now: ctx.now,
        dayBounds: ctx.dayBounds,
      });
    case "unsupported":
      return {
        name: harness.name,
        command: harness.command,
        models: harness.models,
        status: "unsupported",
        source: "none",
        plan: null,
        credits: null,
        buckets: [],
        localTokens: null,
        lastSuccessAtMs: null,
        lastAttemptAtMs: nowMs,
        error: `no token collector for ${sanitizeTerminalText(harness.name)}`,
        refreshing: false,
      };
  }
}

export async function collectLocalTokens(
  harness: HarnessConfig,
  ctx: CollectorContext,
): Promise<LocalTokenUsage | null> {
  if (ctx.which(harness.command) === null) {
    return null;
  }
  switch (resolveCollectorKind(harness)) {
    case "agy":
      return ctx.agyDataDir
        ? collectAgyLocal({
            fs: ctx.fs,
            agyDataDir: ctx.agyDataDir,
            now: ctx.now,
            dayBounds: ctx.dayBounds,
          })
        : null;
    case "claude":
      return collectClaudeLocal({
        fs: ctx.fs,
        claudeConfigDir: ctx.claudeConfigDir,
        now: ctx.now,
        dayBounds: ctx.dayBounds,
      });
    case "codex":
      return collectCodexLocal({
        fs: ctx.fs,
        codexHome: ctx.codexHome,
        now: ctx.now,
        dayBounds: ctx.dayBounds,
      });
    default:
      return null;
  }
}

export interface RefreshCoordinator {
  refreshAll(
    harnesses: readonly HarnessConfig[],
    onResult: (snapshot: HarnessSnapshot) => void,
    onStart?: (harnessName: string) => void,
  ): Promise<void>;
  refreshLocal(
    harnesses: readonly HarnessConfig[],
    onResult: (harnessName: string, usage: LocalTokenUsage | null) => void,
  ): Promise<void>;
}

export function createRefreshCoordinator(ctx: CollectorContext): RefreshCoordinator {
  const inFlightRemote = new Set<string>();
  const inFlightLocal = new Set<string>();
  const retryAt = new Map<CollectorKind, number>();

  return {
    async refreshAll(harnesses, onResult, onStart): Promise<void> {
      const jobs = harnesses.map(async harness => {
        const kind = resolveCollectorKind(harness);
        if (inFlightRemote.has(harness.name) || ctx.now() < (retryAt.get(kind) ?? 0)) {
          return;
        }
        inFlightRemote.add(harness.name);
        onStart?.(harness.name);
        try {
          const snapshot = await collectHarness(harness, ctx);
          if (snapshot.retryAtMs !== undefined) {
            retryAt.set(kind, snapshot.retryAtMs);
          }
          onResult(snapshot);
        } finally {
          inFlightRemote.delete(harness.name);
        }
      });
      await Promise.allSettled(jobs);
    },

    async refreshLocal(harnesses, onResult): Promise<void> {
      const jobs = harnesses.map(async harness => {
        if (inFlightLocal.has(harness.name)) {
          return;
        }
        inFlightLocal.add(harness.name);
        try {
          const usage = await collectLocalTokens(harness, ctx);
          onResult(harness.name, usage);
        } finally {
          inFlightLocal.delete(harness.name);
        }
      });
      await Promise.allSettled(jobs);
    },
  };
}
