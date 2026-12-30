import { describe, expect, test } from "bun:test";
import type { HarnessConfig } from "../dot_config/agent-launcher/select";
import {
  AGY_TIMEOUT_MS,
  collectAgy,
  collectAgyLocal,
  parseAgyTranscriptLines,
  parseAgyUsage,
} from "../dot_config/tokens/collectors/agy";
import {
  CODEX_RPC_TIMEOUT_MS,
  collectCodex,
  collectCodexLocal,
  parseCodexRateLimits,
  parseCodexSessionLines,
} from "../dot_config/tokens/collectors/codex";
import {
  CLAUDE_HTTP_TIMEOUT_MS,
  CLAUDE_USAGE_URL,
  collectClaude,
  collectClaudeLocal,
  parseClaudeCredentialsJson,
  parseClaudeOAuthUsage,
  parseClaudeProjectLines,
  type ClaudeCredentialStore,
} from "../dot_config/tokens/collectors/claude";
import {
  collectHarness,
  createRefreshCoordinator,
  resolveCollectorKind,
  type CollectorContext,
} from "../dot_config/tokens/collectors/registry";
import {
  createBunProcessRunner,
  createFetchHttpClient,
  type FileEntry,
  type FileSystem,
  type HttpClient,
  type HttpResponse,
  type ProcessRequest,
  type ProcessResult,
  type ProcessRunner,
} from "../dot_config/tokens/collectors/types";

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

  test("parseAgyTranscriptLines_sums_today_model_steps_by_model_and_skips_non_model_and_corrupt_lines", () => {
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-30T01:00:00Z",
        content: "hello",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-29T23:55:00Z",
        model: "gemini-4-neon-high",
        input_tokens: 9_999,
        cache_read_tokens: 50_000,
        output_tokens: 500,
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T01:05:00Z",
        model: "gemini-4-neon-high",
        input_tokens: 1_000,
        cache_read_tokens: 20_000,
        output_tokens: 400,
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T01:10:00Z",
        model: "gemini-helium-tiered-xhigh",
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 200,
      }),
      '{"step_index":4,"source":"MODEL","created_at":"2026-12-30T01:11:00Z","truncated',
    ];

    const usage = parseAgyTranscriptLines(lines, dayStart, dayEnd);
    expect(usage.today).toEqual({
      inputTokens: 1_500,
      cachedInputTokens: 20_000,
      cacheWriteTokens: 0,
      outputTokens: 600,
      totalTokens: 22_100,
    });
    expect(usage.byModel).toEqual([
      {
        model: "gemini-4-neon-high",
        inputTokens: 1_000,
        cachedInputTokens: 20_000,
        cacheWriteTokens: 0,
        outputTokens: 400,
        totalTokens: 21_400,
      },
      {
        model: "gemini-helium-tiered-xhigh",
        inputTokens: 500,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 200,
        totalTokens: 700,
      },
    ]);
  });

  test("collectAgy_and_collectAgyLocal_attach_today_tokens_from_brain_transcripts", async () => {
    const transcriptPath = "/home/test/.gemini/antigravity-cli/brain/conv-1/.system_generated/logs/transcript.jsonl";
    const otherPath = "/home/test/.gemini/antigravity-cli/brain/conv-1/notes.jsonl";
    const fs = makeFakeFs({
      [transcriptPath]: {
        mtimeMs: Date.parse("2026-12-30T01:05:00Z"),
        content: JSON.stringify({
          source: "MODEL",
          created_at: "2026-12-30T01:05:00Z",
          model: "gemini-4-neon-high",
          input_tokens: 2_000,
          cache_read_tokens: 8_000,
          output_tokens: 500,
        }),
      },
      [otherPath]: {
        mtimeMs: Date.parse("2026-12-30T01:05:00Z"),
        content: JSON.stringify({
          source: "MODEL",
          created_at: "2026-12-30T01:05:00Z",
          model: "ignored",
          input_tokens: 999_999,
          cache_read_tokens: 0,
          output_tokens: 0,
        }),
      },
    });

    const okRunner: ProcessRunner = {
      async run() {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            command: { name: "usage", data: { groups: [] } },
          }),
          stderr: "",
        };
      },
    };

    const snap = await collectAgy(agyHarness, {
      runner: okRunner,
      fs,
      agyDataDir: "/home/test/.gemini/antigravity-cli",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    });
    expect(snap.status).toBe("live");
    expect(snap.localTokens?.today.totalTokens).toBe(10_500);
    expect(snap.localTokens?.today.outputTokens).toBe(500);

    const emptyLocal = await collectAgyLocal({
      fs: makeFakeFs({}),
      agyDataDir: "/home/test/.gemini/antigravity-cli",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    });
    expect(emptyLocal).toBeNull();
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
    expect(camel.credits).toBe("19,211 left");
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

  test("parseCodexRateLimits_reports_small_and_exhausted_credit_balances", () => {
    const creditsFor = (credits: unknown) => parseCodexRateLimits({ rateLimits: { limitId: "codex", credits } }).credits;
    expect(creditsFor({ hasCredits: true, unlimited: false, balance: "7.259" })).toBe("7.25 left");
    expect(creditsFor({ hasCredits: false, unlimited: false, balance: "0" })).toBe("none left");
    expect(creditsFor({ hasCredits: true, unlimited: true, balance: null })).toBe("unlimited");
    expect(creditsFor(null)).toBeNull();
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
    expect(typeof captured[0]?.stopOnStdoutLine).toBe("function");
    expect(captured[0]?.stopOnStdoutLine?.('{"id":1,"result":{}}')).toBe(false);
    expect(captured[0]?.stopOnStdoutLine?.('{"method":"remoteControl/status/changed"}')).toBe(false);
    expect(captured[0]?.stopOnStdoutLine?.('{"id":2,"result":{}}')).toBe(true);
    expect(captured[0]?.stopOnStdoutLine?.('{"id":2,"error":{"message":"fail"}}')).toBe(true);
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

  test("createBunProcessRunner_keeps_stdin_open_until_stopOnStdoutLine_matches", async () => {
    const active = new Set<Bun.Subprocess>();
    const runner = createBunProcessRunner(active);
    // Child exits immediately on stdin EOF (just like `codex app-server`), and only emits
    // the id=2 JSON-RPC line asynchronously while stdin remains open.
    const script = `
      const reader = Bun.stdin.stream().getReader();
      let eof = false;
      (async () => {
        while (!(await reader.read()).done) {}
        eof = true;
        process.exit(0);
      })();
      console.log(JSON.stringify({ id: 1, result: { ok: true } }));
      await Bun.sleep(40);
      if (!eof) {
        console.log(JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 15 } } } }));
      }
      await Bun.sleep(5000);
    `;
    const res = await runner.run({
      argv: [process.execPath, "-e", script],
      stdin: '{"id":1}\n{"id":2}\n',
      timeoutMs: 3_000,
      stopOnStdoutLine: line => {
        try {
          return (JSON.parse(line) as { id?: unknown }).id === 2;
        } catch {
          return false;
        }
      },
    });
    expect(res.timedOut).toBe(false);
    expect(res.stdout).toContain('"id":2');
    expect(active.size).toBe(0);
  });
});

const claudeHarness: HarnessConfig = {
  name: "claude",
  command: "claude",
  modelFlag: "--model",
  effortFlag: "--effort",
  models: [{ name: "opus", effort: "high" }],
};

describe("claude collector", () => {
  test("parseClaudeOAuthUsage_maps_five_hour_seven_day_model_buckets_and_skips_nulls", () => {
    const parsed = parseClaudeOAuthUsage({
      five_hour: { utilization: 37.0, resets_at: "2026-12-30T04:59:59Z" },
      seven_day: { utilization: 26.0, resets_at: "2027-01-05T14:59:59Z" },
      seven_day_opus: null,
      seven_day_sonnet: { utilization: 1.0, resets_at: "2027-01-06T20:59:59Z" },
      extra_usage: {
        is_enabled: true,
        used_credits: 450,
        monthly_limit: 5000,
        utilization: 9,
        currency: "USD",
        decimal_places: 2,
      },
    });

    expect(parsed.buckets).toEqual([
      {
        id: "five_hour",
        group: "Claude",
        label: "5h",
        window: "5h",
        remainingPercent: 63,
        resetAt: "2026-12-30T04:59:59Z",
        primary: true,
      },
      {
        id: "seven_day",
        group: "Claude",
        label: "7d",
        window: "weekly",
        remainingPercent: 74,
        resetAt: "2027-01-05T14:59:59Z",
        primary: true,
      },
      {
        id: "seven_day_sonnet",
        group: "Claude",
        label: "7d sonnet",
        window: "weekly",
        remainingPercent: 99,
        resetAt: "2027-01-06T20:59:59Z",
        primary: false,
      },
    ]);
    expect(parsed.credits).toBe("$4.50 of $50.00 cap spent");
  });

  test("parseClaudeOAuthUsage_reports_credits_left_without_presenting_the_cap_as_a_balance", () => {
    const creditsFor = (extra: object, spend: object = {}) => {
      const { credits, creditsDetail } = parseClaudeOAuthUsage({
        extra_usage: { used_credits: 320, monthly_limit: 4000, currency: "USD", decimal_places: 2, ...extra },
        spend,
      });
      return { credits, creditsDetail };
    };
    const spent = "$3.20 of $40.00 cap spent";

    expect(creditsFor({ is_enabled: false, disabled_reason: "out_of_credits" }, { balance: null })).toEqual({
      credits: "none left",
      creditsDetail: spent,
    });
    expect(
      creditsFor({ is_enabled: true }, { balance: { amount_minor: 1250, currency: "USD", exponent: 2 } }),
    ).toEqual({ credits: "$12.50 left", creditsDetail: spent });
    expect(creditsFor({ is_enabled: true }, { balance: { unexpected: 1250 } })).toEqual({
      credits: spent,
      creditsDetail: null,
    });
    expect(creditsFor({ is_enabled: true, monthly_limit: null })).toEqual({
      credits: "$3.20 spent",
      creditsDetail: null,
    });
    // Never turned on: nothing to report.
    expect(creditsFor({ is_enabled: false, disabled_reason: null })).toEqual({ credits: null, creditsDetail: null });
  });

  test("parseClaudeProjectLines_deduplicates_streaming_message_ids_filters_today_and_skips_corrupt_lines", () => {
    const lines = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-29T23:50:00Z",
        requestId: "req_old",
        message: {
          id: "msg_old",
          model: "claude-opus-5-6",
          usage: {
            input_tokens: 9_000,
            cache_read_input_tokens: 90_000,
            cache_creation_input_tokens: 0,
            output_tokens: 500,
          },
        },
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-30T01:00:00Z",
        message: { role: "user", content: "hello" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-30T01:00:01Z",
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-opus-5-6",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 2_000,
            cache_creation_input_tokens: 300,
            output_tokens: 10,
          },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-30T01:00:04Z",
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-opus-5-6",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 2_000,
            cache_creation_input_tokens: 300,
            output_tokens: 250,
          },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-30T01:05:00Z",
        requestId: "req_2",
        message: {
          id: "msg_2",
          model: "claude-haiku-5-5",
          usage: {
            input_tokens: 50,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 40,
          },
        },
      }),
      '{"type":"assistant","timestamp":"2026-12-30T01:06:00Z","message":{"truncated',
    ];

    const usage = parseClaudeProjectLines(lines, dayStart, dayEnd);
    expect(usage.today).toEqual({
      inputTokens: 150,
      cachedInputTokens: 2_000,
      cacheWriteTokens: 300,
      outputTokens: 290,
      totalTokens: 2_740,
    });
    expect(usage.byModel).toEqual([
      {
        model: "claude-opus-5-6",
        inputTokens: 100,
        cachedInputTokens: 2_000,
        cacheWriteTokens: 300,
        outputTokens: 250,
        totalTokens: 2_650,
      },
      {
        model: "claude-haiku-5-5",
        inputTokens: 50,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 40,
        totalTokens: 90,
      },
    ]);
  });

  test("collectClaude_sends_oauth_beta_header_and_never_leaks_bearer_token_on_error", async () => {
    const secretToken = "sk-ant-oat01-SUPER-SECRET-TOKEN-999";
    const parsedCred = parseClaudeCredentialsJson(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: secretToken,
          expiresAt: Date.parse("2026-12-31T00:00:00Z"),
          subscriptionType: "max",
        },
      }),
    );
    expect(parsedCred).toEqual({
      accessToken: secretToken,
      expiresAtMs: Date.parse("2026-12-31T00:00:00Z"),
      subscriptionType: "max",
    });

    const projectFile = "/home/test/.claude/projects/repo/session.jsonl";
    const fs = makeFakeFs({
      [projectFile]: {
        mtimeMs: Date.parse("2026-12-30T01:00:00Z"),
        content: JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-30T01:00:00Z",
          message: {
            id: "msg_a",
            model: "claude-opus-5-6",
            usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 0, output_tokens: 50 },
          },
        }),
      },
    });

    const credStore: ClaudeCredentialStore = { async read() { return parsedCred; } };
    const seenRequests: Array<{ url: string; headers: Record<string, string>; timeoutMs: number }> = [];
    const okHttp: HttpClient = {
      async get(url, headers, timeoutMs): Promise<HttpResponse> {
        seenRequests.push({ url, headers, timeoutMs });
        return {
          status: 200,
          ok: true,
          body: JSON.stringify({
            five_hour: { utilization: 20, resets_at: "2026-12-30T06:00:00Z" },
            seven_day: { utilization: 10, resets_at: "2027-01-05T00:00:00Z" },
          }),
        };
      },
    };

    const live = await collectClaude(claudeHarness, {
      http: okHttp,
      credentials: credStore,
      fs,
      claudeConfigDir: "/home/test/.claude",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    });
    expect(seenRequests[0]).toEqual({
      url: CLAUDE_USAGE_URL,
      headers: {
        Authorization: `Bearer ${secretToken}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
      timeoutMs: CLAUDE_HTTP_TIMEOUT_MS,
    });
    expect(live.status).toBe("live");
    expect(live.plan).toBe("max");
    expect(live.buckets[0]?.remainingPercent).toBe(80);
    expect(live.localTokens?.today.totalTokens).toBe(150);

    // Error echoing secret token must be redacted
    const leakyHttp: HttpClient = {
      async get(): Promise<HttpResponse> {
        return {
          status: 401,
          ok: false,
          body: `Unauthorized for token ${secretToken} in header`,
        };
      },
    };
    const errSnap = await collectClaude(claudeHarness, {
      http: leakyHttp,
      credentials: credStore,
      fs,
      claudeConfigDir: "/home/test/.claude",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    });
    expect(errSnap.status).toBe("error");
    expect(errSnap.error).not.toContain(secretToken);
    expect(errSnap.localTokens?.today.totalTokens).toBe(150);

    // Missing credentials with local tokens -> cached with clear reason
    const missingCreds: ClaudeCredentialStore = { async read() { return null; } };
    const noCredSnap = await collectClaude(claudeHarness, {
      http: okHttp,
      credentials: missingCreds,
      fs,
      claudeConfigDir: "/home/test/.claude",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    });
    expect(noCredSnap.status).toBe("cached");
    expect(noCredSnap.error).toContain("credentials missing");
    expect(noCredSnap.localTokens?.today.totalTokens).toBe(150);

    // Expired credentials without local tokens -> error
    const expiredCreds: ClaudeCredentialStore = {
      async read() {
        return { accessToken: secretToken, expiresAtMs: Date.parse("2026-12-29T00:00:00Z"), subscriptionType: "max" };
      },
    };
    const expiredSnap = await collectClaude(claudeHarness, {
      http: okHttp,
      credentials: expiredCreds,
      fs: makeFakeFs({}),
      claudeConfigDir: "/home/test/.claude",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    });
    expect(expiredSnap.status).toBe("error");
    expect(expiredSnap.error).toContain("credentials expired");
    expect(expiredSnap.error).not.toContain(secretToken);

    const localOnly = await collectClaudeLocal({
      fs,
      claudeConfigDir: "/home/test/.claude",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    });
    expect(localOnly?.today.totalTokens).toBe(150);
  });

  test("parseClaudeProjectLines_keeps_latest_streaming_chunk_even_when_arriving_out_of_order", () => {
    const lines = [
      // Final chunk appears first (later timestamp, higher output_tokens)
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-30T01:00:09Z",
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-opus-5-6",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 2_000,
            cache_creation_input_tokens: 300,
            output_tokens: 450,
          },
        },
      }),
      // Earlier partial chunk appears later (earlier timestamp, lower output_tokens)
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-30T01:00:02Z",
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-opus-5-6",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 2_000,
            cache_creation_input_tokens: 300,
            output_tokens: 12,
          },
        },
      }),
      // Same timestamp tie-break: smaller total must not overwrite larger total
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-30T01:00:09Z",
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-opus-5-6",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 2_000,
            cache_creation_input_tokens: 300,
            output_tokens: 200,
          },
        },
      }),
    ];

    const usage = parseClaudeProjectLines(lines, dayStart, dayEnd);
    expect(usage.today.outputTokens).toBe(450);
    expect(usage.today.totalTokens).toBe(2_850);
  });

  test("collectClaude_redacts_bearer_token_even_when_split_by_ansi_escapes", async () => {
    const secretToken = "sk-ant-oat01-SPLIT-SECRET-999";
    const splitBody = `Unauthorized for sk-ant-oat01-\x1b[31mSPLIT-SECRET\x1b[0m-999`;
    const credStore: ClaudeCredentialStore = {
      async read() {
        return { accessToken: secretToken, expiresAtMs: null, subscriptionType: "max" };
      },
    };
    const http: HttpClient = {
      async get() {
        return { status: 401, ok: false, body: splitBody };
      },
    };

    const snap = await collectClaude(claudeHarness, {
      http,
      credentials: credStore,
      fs: makeFakeFs({}),
      claudeConfigDir: "/home/test/.claude",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    });
    expect(snap.status).toBe("error");
    expect(snap.error).not.toContain(secretToken);
    expect(snap.error).toContain("[redacted]");
  });

  test("createFetchHttpClient_aborts_in_flight_request_when_shutdown_signal_fires", async () => {
    const shutdown = new AbortController();
    let aborted = false;
    const fakeFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      })) as typeof fetch;

    const client = createFetchHttpClient(shutdown.signal, fakeFetch);
    const pending = client.get("https://example.invalid", {}, 10_000);
    shutdown.abort();
    await expect(pending).rejects.toThrow("aborted");
    expect(aborted).toBe(true);
  });
});

describe("registry and refresh coordinator", () => {
  test("a Claude 429 pauses only its quota requests until Retry-After, then recovers", async () => {
    let now = dayStart;
    let requests = 0;
    const http = createFetchHttpClient(undefined, (async () => {
      requests++;
      return requests === 1
        ? new Response('{"error":{"type":"rate_limit_error","message":"Rate limited. Please try again later."}}', {
            status: 429, headers: { "Retry-After": "615" },
          })
        : Response.json({ five_hour: { utilization: 6 } });
    }) as typeof fetch);
    const coordinator = createRefreshCoordinator({
      http,
      claudeCredentials: {
        async read() { return { accessToken: "tok", expiresAtMs: null, subscriptionType: "max" }; },
      },
      runner: {
        async run() {
          const stdout = JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } });
          return { exitCode: 0, stdout, stderr: "" };
        },
      },
      fs: makeFakeFs({}),
      which: command => command,
      claudeConfigDir: "/claude",
      codexHome: "/codex",
      now: () => now,
      dayBounds: fixedDayBounds,
    });
    const seen: string[] = [];
    const refresh = () => coordinator.refreshAll([claudeHarness, agyHarness], snapshot => {
      seen.push(snapshot.name + " " + snapshot.status);
    });
    await refresh();
    expect(seen).toContain("claude error");
    seen.length = 0;
    now += 60_000;
    await refresh();
    now = dayStart + 614_999;
    await refresh();
    expect(requests).toBe(1);
    expect(seen).toEqual(["agy live", "agy live"]);
    now++;
    await refresh();
    expect(seen).toContain("claude live");
    expect(requests).toBe(2);
  });

  test("Claude 429s use an HTTP date or fall back to five minutes without a usable retry time", async () => {
    for (const [retryAfter, delayMs] of [
      ["Wed, 30 Dec 2026 00:12:00 GMT", 720_000],
      [undefined, 300_000],
      ["0", 300_000],
      ["invalid", 300_000],
    ] as const) {
      const snapshot = await collectClaude(claudeHarness, {
        http: { async get() { return { status: 429, ok: false, body: "raw provider response", retryAfter }; } },
        credentials: { async read() { return { accessToken: "tok", expiresAtMs: null, subscriptionType: "max" }; } },
        fs: makeFakeFs({}),
        claudeConfigDir: "/claude",
        now: () => dayStart,
        dayBounds: fixedDayBounds,
      });
      expect(snapshot.retryAtMs).toBe(dayStart + delayMs);
      expect(snapshot.error).toContain("429");
      expect(snapshot.error).not.toContain("raw provider response");
    }
  });

  test("registry_marks_missing_and_unsupported_harnesses_explicitly", async () => {
    const piHarness: HarnessConfig = {
      name: "pi",
      command: "pi",
      modelFlag: "--model",
      models: [{ name: "gemini" }],
    };
    expect(resolveCollectorKind(agyHarness)).toBe("agy");
    expect(resolveCollectorKind(claudeHarness)).toBe("claude");
    expect(resolveCollectorKind(codexHarness)).toBe("codex");
    expect(resolveCollectorKind(piHarness)).toBe("unsupported");

    const baseCtx: CollectorContext = {
      runner: { async run() { return { exitCode: 0, stdout: "", stderr: "" }; } },
      http: { async get() { return { status: 200, ok: true, body: "{}" }; } },
      claudeCredentials: { async read() { return null; } },
      fs: makeFakeFs({}),
      which: cmd => (cmd === "pi" ? "/usr/local/bin/pi" : null),
      claudeConfigDir: "/home/test/.claude",
      codexHome: "/home/test/.codex",
      now: () => 1_000,
      dayBounds: fixedDayBounds,
    };

    const missing = await collectHarness(agyHarness, baseCtx);
    expect(missing.status).toBe("missing");
    expect(missing.error).toContain("not found on PATH");

    const unsupported = await collectHarness(piHarness, baseCtx);
    expect(unsupported.status).toBe("unsupported");
  });

  test("refreshCoordinator_deduplicates_overlapping_in_flight_polls_per_harness", async () => {
    let agyCalls = 0;
    let claudeCalls = 0;
    let resolveAgy!: () => void;
    const agyGate = new Promise<void>(resolve => { resolveAgy = resolve; });

    const ctx: CollectorContext = {
      runner: {
        async run() {
          agyCalls++;
          await agyGate;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: "SUCCESS",
              command: { name: "usage", data: { groups: [] } },
            }),
            stderr: "",
          };
        },
      },
      http: {
        async get() {
          claudeCalls++;
          return {
            status: 200,
            ok: true,
            body: JSON.stringify({ five_hour: { utilization: 10, resets_at: "2026-12-30T05:00:00Z" } }),
          };
        },
      },
      claudeCredentials: {
        async read() {
          return { accessToken: "tok", expiresAtMs: null, subscriptionType: "max" };
        },
      },
      fs: makeFakeFs({}),
      which: cmd => `/usr/bin/${cmd}`,
      claudeConfigDir: "/home/test/.claude",
      codexHome: "/home/test/.codex",
      now: () => Date.parse("2026-12-30T02:00:00Z"),
      dayBounds: fixedDayBounds,
    };

    const coordinator = createRefreshCoordinator(ctx);
    const seen: string[] = [];
    const first = coordinator.refreshAll([agyHarness, claudeHarness], snap => seen.push(snap.name));
    // Wait a microtask so claude finishes while agy is still blocked on agyGate
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(agyCalls).toBe(1);
    expect(claudeCalls).toBe(1);

    // Second refresh while agy is still in-flight: agy must NOT start a second call, claude SHOULD refresh again
    const second = coordinator.refreshAll([agyHarness, claudeHarness], snap => seen.push(snap.name));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(agyCalls).toBe(1);
    expect(claudeCalls).toBe(2);

    resolveAgy();
    await Promise.all([first, second]);
    expect(seen.filter(n => n === "agy")).toHaveLength(1);
    expect(seen.filter(n => n === "claude")).toHaveLength(2);
  });
});
