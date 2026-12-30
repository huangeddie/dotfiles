import { describe, expect, test } from "bun:test";
import type { HarnessConfig } from "../dot_config/agent-launcher/select";
import { AGY_TIMEOUT_MS, collectAgy, parseAgyUsage } from "../dot_config/tokens/collectors/agy";
import {
  CODEX_RPC_TIMEOUT_MS,
  collectCodex,
  collectCodexLocal,
  parseCodexRateLimits,
  parseCodexSessionLines,
} from "../dot_config/tokens/collectors/codex";
import type { FileEntry, FileSystem, ProcessRequest, ProcessResult, ProcessRunner } from "../dot_config/tokens/collectors/types";

const agyHarness: HarnessConfig = {
  name: "agy",
  command: "agy",
  modelFlag: "--model",
  models: [{ name: "gemini-4-neon-high" }],
};

const codexHarness: HarnessConfig = {
  name: "codex",
  command: "codex",
  modelFlag: "--model",
  effortFlag: "--profile",
  models: [{ name: "gpt-6.3-astra", effort: "high" }],
};

function makeFakeFs(files: Record<string, { content: string; mtimeMs: number }>): FileSystem {
  return {
    async readText(path: string): Promise<string | null> {
      return files[path]?.content ?? null;
    },
    async listFiles(dir: string, suffix: string): Promise<FileEntry[]> {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      return Object.entries(files)
        .filter(([path]) => path.startsWith(prefix) && path.endsWith(suffix))
        .map(([path, entry]) => ({ path, mtimeMs: entry.mtimeMs }));
    },
  };
}

const dayStart = Date.parse("2026-12-30T00:00:00Z");
const dayEnd = Date.parse("2026-12-31T00:00:00Z");
const fixedDayBounds = () => ({ startMs: dayStart, endMs: dayEnd });

describe("agy collector", () => {
  test("parseAgyUsage_extracts_groups_marks_configured_model_group_primary_and_normalizes_fractions", () => {
    const stdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.8209,
                  reset_time: "2027-01-02T21:51:26Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.7709,
                  reset_time: "2026-12-30T03:50:34Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "2027-01-06T03:27:28Z",
                },
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "2026-12-30T08:27:28Z",
                },
              ],
            },
          ],
        },
      },
    });

    const buckets = parseAgyUsage(stdout, [{ name: "gemini-4-neon-high" }]);
    expect(buckets).toHaveLength(4);
    expect(buckets.find(b => b.id === "gemini-5h")).toEqual({
      id: "gemini-5h",
      group: "Gemini Models",
      label: "5h",
      window: "5h",
      remainingPercent: 77,
      resetAt: "2026-12-30T03:50:34Z",
      primary: true,
    });
    expect(buckets.find(b => b.id === "gemini-weekly")).toEqual({
      id: "gemini-weekly",
      group: "Gemini Models",
      label: "7d",
      window: "weekly",
      remainingPercent: 82,
      resetAt: "2027-01-02T21:51:26Z",
      primary: true,
    });
    expect(buckets.find(b => b.id === "3p-5h")?.primary).toBe(false);
    expect(buckets.find(b => b.id === "3p-weekly")?.primary).toBe(false);
  });

  test("collectAgy_sanitizes_ansi_spinner_stderr_on_nonzero_exit_and_timeout", async () => {
    const requests: ProcessRequest[] = [];
    const errorRunner: ProcessRunner = {
      async run(req: ProcessRequest): Promise<ProcessResult> {
        requests.push(req);
        return {
          exitCode: 1,
          stdout: "",
          stderr: "\r⠋ Fetching...\x1b[31mauth expired\x1b[0m\n",
        };
      },
    };

    const errSnapshot = await collectAgy(agyHarness, { runner: errorRunner, now: () => 5_000 });
    expect(requests[0]).toEqual({
      argv: ["agy", "usage", "--json"],
      timeoutMs: AGY_TIMEOUT_MS,
    });
    expect(errSnapshot.status).toBe("error");
    expect(errSnapshot.error).toContain("auth expired");
    expect(errSnapshot.error).not.toContain("\x1b");
    expect(errSnapshot.error).not.toContain("\r");

    const timeoutRunner: ProcessRunner = {
      async run(): Promise<ProcessResult> {
        return { exitCode: null, stdout: "", stderr: "", timedOut: true };
      },
    };
    const timeoutSnapshot = await collectAgy(agyHarness, { runner: timeoutRunner, now: () => 6_000 });
    expect(timeoutSnapshot.status).toBe("error");
    expect(timeoutSnapshot.error?.toLowerCase()).toContain("timed out");
  });
});

describe("codex collector", () => {
  test("parseCodexRateLimits_handles_app_server_camelCase_and_session_snake_case", () => {
    const camel = parseCodexRateLimits({
      rateLimits: {
        limitId: "codex",
        planType: "plus",
        primary: {
          usedPercent: 59,
          windowDurationMins: 300,
          resetsAt: 1798602512,
        },
        secondary: null,
        credits: {
          hasCredits: true,
          unlimited: false,
          balance: "19211.4833900000",
        },
      },
    });
    expect(camel.plan).toBe("plus");
    expect(camel.credits).toBe("19211.48");
    expect(camel.buckets).toEqual([
      {
        id: "codex:primary",
        group: "codex",
        label: "5h",
        window: "5h",
        remainingPercent: 41,
        resetAt: new Date(1798602512 * 1000).toISOString(),
        primary: true,
      },
    ]);

    const snake = parseCodexRateLimits({
      limit_id: "codex",
      plan_type: "plus",
      primary: {
        used_percent: 59.0,
        window_minutes: 300,
        resets_at: 1798602512,
      },
      secondary: {
        used_percent: 9.0,
        window_minutes: 10080,
        resets_at: 1799114933,
      },
      credits: {
        has_credits: true,
        unlimited: false,
        balance: "19211.4833900000",
      },
    });
    expect(snake.plan).toBe("plus");
    expect(snake.buckets).toHaveLength(2);
    expect(snake.buckets[0]?.remainingPercent).toBe(41);
    expect(snake.buckets[1]).toEqual({
      id: "codex:secondary",
      group: "codex",
      label: "7d",
      window: "weekly",
      remainingPercent: 91,
      resetAt: new Date(1799114933 * 1000).toISOString(),
      primary: true,
    });
  });

  test("parseCodexSessionLines_sums_today_last_token_usage_ignores_yesterday_and_skips_corrupt_lines", () => {
    const lines = [
      JSON.stringify({
        timestamp: "2026-12-29T23:55:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 9_999,
              cached_input_tokens: 9_000,
              cache_write_input_tokens: 0,
              output_tokens: 500,
              total_tokens: 10_499,
            },
          },
          rate_limits: {
            primary: { used_percent: 10, window_minutes: 300, resets_at: 1798590000 },
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-30T01:10:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 1_000,
              cached_input_tokens: 800,
              cache_write_input_tokens: 50,
              output_tokens: 200,
              total_tokens: 1_200,
            },
          },
          rate_limits: {
            primary: { used_percent: 55, window_minutes: 300, resets_at: 1798602512 },
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-30T01:15:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 500,
              cached_input_tokens: 300,
              cache_write_input_tokens: 0,
              output_tokens: 100,
              total_tokens: 600,
            },
          },
          rate_limits: {
            primary: { used_percent: 60, window_minutes: 300, resets_at: 1798602512 },
          },
        },
      }),
      '{"timestamp":"2026-12-30T01:16:00Z","type":"event_msg","payload":{"truncated',
    ];

    const parsed = parseCodexSessionLines(lines, dayStart, dayEnd);
    expect(parsed.localTokens.today).toEqual({
      inputTokens: 1_500,
      cachedInputTokens: 1_100,
      cacheWriteTokens: 50,
      outputTokens: 300,
      totalTokens: 1_800,
    });
    expect((parsed.latestRateLimits as { primary: { used_percent: number } }).primary.used_percent).toBe(60);
    expect(parsed.latestRateLimitsAtMs).toBe(Date.parse("2026-12-30T01:15:00Z"));
  });

  test("collectCodex_uses_app_server_jsonrpc_and_falls_back_to_local_session_rate_limits", async () => {
    const sessionPath = "/home/test/.codex/sessions/2026/12/30/rollout-1.jsonl";
    const sessionContent = [
      JSON.stringify({
        timestamp: "2026-12-30T01:00:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 2_000,
              cached_input_tokens: 1_500,
              cache_write_input_tokens: 0,
              output_tokens: 400,
              total_tokens: 2_400,
            },
          },
          rate_limits: {
            limit_id: "codex",
            plan_type: "plus",
            primary: { used_percent: 40, window_minutes: 300, resets_at: 1798602512 },
          },
        },
      }),
    ].join("\n");

    const fs = makeFakeFs({
      [sessionPath]: { content: sessionContent, mtimeMs: Date.parse("2026-12-30T01:00:00Z") },
    });

    const captured: ProcessRequest[] = [];
    const liveRunner: ProcessRunner = {
      async run(req: ProcessRequest): Promise<ProcessResult> {
        captured.push(req);
        return {
          exitCode: 0,
          stdout: [
            JSON.stringify({ jsonrpc: "2.0", id: 1, result: { userAgent: "codex" } }),
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              result: {
                rateLimits: {
                  limitId: "codex",
                  planType: "plus",
                  primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1798602512 },
                  secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1799114933 },
                  credits: null,
                },
              },
            }),
          ].join("\n"),
          stderr: "",
        };
      },
    };

    const live = await collectCodex(codexHarness, {
      runner: liveRunner,
      fs,
      codexHome: "/home/test/.codex",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    });
    expect(captured[0]?.argv).toEqual(["codex", "app-server"]);
    expect(captured[0]?.timeoutMs).toBe(CODEX_RPC_TIMEOUT_MS);
    expect(captured[0]?.stdin).toContain('"method":"initialize"');
    expect(captured[0]?.stdin).toContain('"method":"initialized"');
    expect(captured[0]?.stdin).toContain('"method":"account/rateLimits/read"');
    expect(live.status).toBe("live");
    expect(live.source).toBe("live");
    expect(live.buckets.find(b => b.window === "5h")?.remainingPercent).toBe(75);
    expect(live.localTokens?.today.totalTokens).toBe(2_400);

    const failingRunner: ProcessRunner = {
      async run(): Promise<ProcessResult> {
        return { exitCode: 1, stdout: "", stderr: "\x1b[31mnetwork offline\x1b[0m" };
      },
    };
    const fallback = await collectCodex(codexHarness, {
      runner: failingRunner,
      fs,
      codexHome: "/home/test/.codex",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    });
    expect(fallback.status).toBe("cached");
    expect(fallback.source).toBe("local-cache");
    expect(fallback.buckets[0]?.remainingPercent).toBe(60);
    expect(fallback.localTokens?.today.totalTokens).toBe(2_400);
    expect(fallback.error).toContain("network offline");
    expect(fallback.error).not.toContain("\x1b");

    const localOnly = await collectCodexLocal({
      fs,
      codexHome: "/home/test/.codex",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    });
    expect(localOnly?.today.totalTokens).toBe(2_400);
  });
});
