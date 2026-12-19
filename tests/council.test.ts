import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_TIMEOUT_SECONDS,
  UsageError,
  buildInvocation,
  formatDryRun,
  formatList,
  formatReport,
  hasFailures,
  parseCliArgs,
  parseConfig,
  readPromptInput,
  resolveConfigPath,
  resolveProviders,
  runCouncil,
  type DelegateResult,
  type ProcessOutput,
  type ProviderConfig,
  type ProviderInvocation,
  type RunnerDeps,
} from "../dot_config/council/run";

function fakeWhich(available: string[]): (command: string) => string | null {
  const installed = new Set(available);
  return command => (installed.has(command) ? `/usr/bin/${command}` : null);
}

describe("parseConfig", () => {
  test("parses multi-provider TOML across stdin, arg, flag, default delivery, and empty args", () => {
    const providers = parseConfig(`
      [providers.claude]
      label = "Claude Opus"
      command = "claude"
      args = ["--print"]
      prompt_mode = "stdin"

      [providers.gemini]
      label = "Gemini"
      command = "agy"
      args = ["--mode", "plan"]
      prompt_flag = "--print"

      [providers.gpt]
      label = "GPT"
      command = "pi"
      args = ["--print"]
      prompt_mode = "arg"

      [providers.minimal]
      label = "Minimal"
      command = "custom-cli"
      args = []
    `);

    expect(providers).toEqual([
      {
        name: "claude",
        label: "Claude Opus",
        command: "claude",
        args: ["--print"],
        prompt: { kind: "stdin" },
      },
      {
        name: "gemini",
        label: "Gemini",
        command: "agy",
        args: ["--mode", "plan"],
        prompt: { kind: "flag", flag: "--print" },
      },
      {
        name: "gpt",
        label: "GPT",
        command: "pi",
        args: ["--print"],
        prompt: { kind: "arg" },
      },
      {
        name: "minimal",
        label: "Minimal",
        command: "custom-cli",
        args: [],
        prompt: { kind: "stdin" },
      },
    ]);
  });

  test("parses the checked-in starter config with claude, gemini, and gpt", () => {
    const configPath = join(import.meta.dir, "..", "dot_config", "council", "config.toml");
    const providers = parseConfig(readFileSync(configPath, "utf8"));
    const byName = new Map(providers.map(provider => [provider.name, provider]));

    expect([...byName.keys()]).toEqual(["claude", "gemini", "gpt"]);
    expect(byName.get("claude")).toMatchObject({
      label: "Claude Opus",
      command: "claude",
      prompt: { kind: "stdin" },
    });
    expect(byName.get("gemini")).toMatchObject({
      label: "Gemini",
      command: "agy",
      prompt: { kind: "flag", flag: "--print" },
    });
    expect(byName.get("gpt")).toMatchObject({
      label: "GPT",
      command: "pi",
      prompt: { kind: "arg" },
    });
    expect(byName.get("gpt")?.args).toContain("--no-mcp");
  });

  test("rejects malformed TOML and missing or empty providers table", () => {
    expect(() => parseConfig("[providers.broken")).toThrow(/Invalid TOML/i);
    expect(() => parseConfig("")).toThrow(/providers/i);
    expect(() => parseConfig("[providers]\n")).toThrow(/at least one provider/i);
  });

  test("rejects unknown top-level and provider keys", () => {
    expect(() =>
      parseConfig(`
        extra = true
        [providers.claude]
        label = "Claude"
        command = "claude"
        args = []
      `),
    ).toThrow(/unknown top-level/i);

    expect(() =>
      parseConfig(`
        [providers.claude]
        label = "Claude"
        command = "claude"
        args = []
        unknown_key = "nope"
      `),
    ).toThrow(/unknown key/i);
  });

  test("rejects empty or non-string label, command, args entries, and invalid prompt settings", () => {
    expect(() =>
      parseConfig(`
        [providers.claude]
        label = "   "
        command = "claude"
        args = []
      `),
    ).toThrow(/label/i);

    expect(() =>
      parseConfig(`
        [providers.claude]
        label = "Claude"
        command = ""
        args = []
      `),
    ).toThrow(/command/i);

    expect(() =>
      parseConfig(`
        [providers.claude]
        label = "Claude"
        command = "claude"
        args = ["--print", ""]
      `),
    ).toThrow(/args\[1\]/i);

    expect(() =>
      parseConfig(`
        [providers.claude]
        label = "Claude"
        command = "claude"
        args = "not-an-array"
      `),
    ).toThrow(/args/i);

    expect(() =>
      parseConfig(`
        [providers.claude]
        label = "Claude"
        command = "claude"
        args = []
        prompt_mode = "file"
      `),
    ).toThrow(/prompt_mode/i);

    expect(() =>
      parseConfig(`
        [providers.claude]
        label = "Claude"
        command = "claude"
        args = []
        prompt_mode = "stdin"
        prompt_flag = "--print"
      `),
    ).toThrow(/both prompt_flag and prompt_mode/i);
  });
});

describe("parseCliArgs", () => {
  test("parses help, list, dry-run, providers, timeout, prompt, and prompt-file options", () => {
    expect(parseCliArgs(["--help"])).toEqual({
      mode: "help",
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    });
    expect(parseCliArgs(["-h"])).toEqual({
      mode: "help",
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    });
    expect(parseCliArgs(["--list"])).toEqual({
      mode: "list",
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    });
    expect(parseCliArgs(["--dry-run", "--providers", "claude, gpt, claude", "--timeout", "0", "--prompt", "review diff"])).toEqual({
      mode: "dry-run",
      providers: ["claude", "gpt"],
      timeoutSeconds: 0,
      prompt: "review diff",
    });
    expect(parseCliArgs(["--timeout", "120.5", "--prompt-file", "/tmp/prompt.txt"])).toEqual({
      mode: "run",
      timeoutSeconds: 120.5,
      promptFile: "/tmp/prompt.txt",
    });
  });

  test("rejects malformed provider lists, invalid timeouts, conflicting or empty prompts, and unknown args", () => {
    for (const badArgs of [
      ["--providers", ""],
      ["--providers", "claude,"],
      ["--providers", ",claude"],
      ["--providers"],
      ["--timeout", "-5"],
      ["--timeout", "abc"],
      ["--timeout", "NaN"],
      ["--timeout"],
      ["--prompt", "   "],
      ["--prompt"],
      ["--prompt-file", "  "],
      ["--prompt-file"],
      ["--prompt", "hi", "--prompt-file", "/tmp/p.txt"],
      ["--unknown"],
      ["unexpected-positional"],
    ]) {
      expect(() => parseCliArgs(badArgs)).toThrow(UsageError);
    }
  });
});

describe("resolveConfigPath", () => {
  test("prefers COUNCIL_CONFIG, then XDG_CONFIG_HOME, then ~/.config/council/config.toml", () => {
    expect(
      resolveConfigPath(
        { COUNCIL_CONFIG: "/custom/council.toml", XDG_CONFIG_HOME: "/xdg" },
        "/home/user",
      ),
    ).toBe("/custom/council.toml");

    expect(
      resolveConfigPath({ XDG_CONFIG_HOME: "/xdg" }, "/home/user"),
    ).toBe("/xdg/council/config.toml");

    expect(resolveConfigPath({}, "/home/user")).toBe(
      "/home/user/.config/council/config.toml",
    );
  });
});

describe("resolveProviders", () => {
  const configured: ProviderConfig[] = [
    { name: "claude", label: "Claude Opus", command: "claude", args: ["--print"], prompt: { kind: "stdin" } },
    { name: "gemini", label: "Gemini", command: "agy", args: ["--mode", "plan"], prompt: { kind: "flag", flag: "--print" } },
    { name: "gpt", label: "GPT", command: "pi", args: ["--print"], prompt: { kind: "arg" } },
  ];

  test("skips unavailable providers by default while preserving config order", () => {
    const resolved = resolveProviders(configured, undefined, fakeWhich(["pi", "claude"]));
    expect(resolved.map(provider => provider.name)).toEqual(["claude", "gpt"]);
  });

  test("throws when zero configured providers are available on PATH", () => {
    expect(() => resolveProviders(configured, undefined, fakeWhich([]))).toThrow(
      /no configured council providers found on PATH/i,
    );
  });

  test("returns requested subset in config order and rejects unknown or unavailable requested providers", () => {
    const resolved = resolveProviders(configured, ["gpt", "claude"], fakeWhich(["claude", "agy", "pi"]));
    expect(resolved.map(provider => provider.name)).toEqual(["claude", "gpt"]);

    expect(() =>
      resolveProviders(configured, ["claude", "nonexistent"], fakeWhich(["claude", "agy", "pi"])),
    ).toThrow(/unknown provider.*nonexistent/i);

    expect(() =>
      resolveProviders(configured, ["gemini"], fakeWhich(["claude", "pi"])),
    ).toThrow(/gemini.*agy.*not found on PATH/i);
  });
});

describe("buildInvocation", () => {
  const trickyPrompt = "-review 'this'\nline 2";

  test("builds stdin, arg, and flag invocations safely for prompts with leading dashes, quotes, and newlines", () => {
    expect(
      buildInvocation(
        { name: "claude", label: "Claude", command: "claude", args: ["--print"], prompt: { kind: "stdin" } },
        trickyPrompt,
      ),
    ).toEqual({
      provider: { name: "claude", label: "Claude", command: "claude", args: ["--print"], prompt: { kind: "stdin" } },
      argv: ["claude", "--print"],
      stdin: trickyPrompt,
    });

    expect(
      buildInvocation(
        { name: "gpt", label: "GPT", command: "pi", args: ["--print"], prompt: { kind: "arg" } },
        trickyPrompt,
      ),
    ).toEqual({
      provider: { name: "gpt", label: "GPT", command: "pi", args: ["--print"], prompt: { kind: "arg" } },
      argv: ["pi", "--print", "--", trickyPrompt],
    });

    expect(
      buildInvocation(
        { name: "gemini", label: "Gemini", command: "agy", args: ["--mode", "plan"], prompt: { kind: "flag", flag: "--print" } },
        trickyPrompt,
      ),
    ).toEqual({
      provider: { name: "gemini", label: "Gemini", command: "agy", args: ["--mode", "plan"], prompt: { kind: "flag", flag: "--print" } },
      argv: ["agy", "--mode", "plan", "--print", trickyPrompt],
    });
  });
});

describe("formatList and formatDryRun", () => {
  const configured: ProviderConfig[] = [
    { name: "claude", label: "Claude Opus", command: "claude", args: ["--print"], prompt: { kind: "stdin" } },
    { name: "gemini", label: "Gemini", command: "agy", args: ["--mode", "plan"], prompt: { kind: "flag", flag: "--print" } },
  ];

  test("formatList reports name, label, command, and available/missing status", () => {
    const out = formatList(configured, fakeWhich(["claude"]));
    expect(out).toContain("claude");
    expect(out).toContain("Claude Opus");
    expect(out).toContain("available");
    expect(out).toContain("gemini");
    expect(out).toContain("agy");
    expect(out).toContain("missing");
  });

  test("formatDryRun prints label, delivery mode, and safely shell-quoted commands", () => {
    const invocations = [
      buildInvocation(configured[0]!, "-check 'a'"),
      buildInvocation(configured[1]!, "-check 'a'"),
    ];
    const out = formatDryRun(invocations);
    expect(out).toContain("Claude Opus (claude)");
    expect(out).toContain("prompt: stdin");
    expect(out).toContain("command: claude --print");
    expect(out).toContain("Gemini (gemini)");
    expect(out).toContain("prompt: flag (--print)");
    expect(out).toContain("command: agy --mode plan --print '-check '\\''a'\\'''");
  });
});

describe("runCouncil", () => {
  const providers: ProviderConfig[] = [
    { name: "claude", label: "Claude Opus", command: "claude", args: ["--print"], prompt: { kind: "stdin" } },
    { name: "gemini", label: "Gemini", command: "agy", args: ["--mode", "plan"], prompt: { kind: "flag", flag: "--print" } },
  ];

  test("launches all invocations concurrently, preserves config order, and forwards cwd and timeoutMs", async () => {
    const started: string[] = [];
    const seenOptions: Array<{ cwd: string; timeoutMs: number }> = [];
    const resolvers = new Map<string, (output: ProcessOutput) => void>();

    const deps: RunnerDeps = {
      spawn: (invocation: ProviderInvocation, options) => {
        started.push(invocation.provider.name);
        seenOptions.push(options);
        return new Promise<ProcessOutput>(resolve => {
          resolvers.set(invocation.provider.name, resolve);
        });
      },
    };

    const invocations = providers.map(provider => buildInvocation(provider, "audit"));
    const pending = runCouncil(invocations, { cwd: "/repo", timeoutSeconds: 45 }, deps);

    expect(started).toEqual(["claude", "gemini"]);
    expect(seenOptions).toEqual([
      { cwd: "/repo", timeoutMs: 45_000 },
      { cwd: "/repo", timeoutMs: 45_000 },
    ]);

    // Finish second provider before first to confirm config order is preserved.
    resolvers.get("gemini")!({ exitCode: 0, stdout: "gemini ok", stderr: "", timedOut: false, durationMs: 12 });
    resolvers.get("claude")!({ exitCode: 0, stdout: "claude ok", stderr: "", timedOut: false, durationMs: 34 });

    const results = await pending;
    expect(results.map(result => result.provider.name)).toEqual(["claude", "gemini"]);
    expect(results.map(result => result.stdout)).toEqual(["claude ok", "gemini ok"]);
  });

  test("catches spawn errors per provider without aborting siblings and passes timeoutMs 0 when disabled", async () => {
    const seenTimeouts: number[] = [];
    const deps: RunnerDeps = {
      spawn: async (invocation, options) => {
        seenTimeouts.push(options.timeoutMs);
        if (invocation.provider.name === "claude") {
          throw new Error("ENOENT: claude");
        }
        return { exitCode: 0, stdout: "gemini ok", stderr: "", timedOut: false, durationMs: 5 };
      },
    };

    const invocations = providers.map(provider => buildInvocation(provider, "audit"));
    const results = await runCouncil(invocations, { cwd: "/repo", timeoutSeconds: 0 }, deps);

    expect(seenTimeouts).toEqual([0, 0]);
    expect(results[0]).toMatchObject({
      provider: providers[0],
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      spawnError: "ENOENT: claude",
    });
    expect(results[1]).toMatchObject({
      provider: providers[1],
      exitCode: 0,
      stdout: "gemini ok",
      timedOut: false,
    });
  });
});

describe("hasFailures and formatReport", () => {
  const baseProvider: ProviderConfig = {
    name: "claude",
    label: "Claude Opus",
    command: "claude",
    args: ["--print"],
    prompt: { kind: "stdin" },
  };
  const geminiProvider: ProviderConfig = {
    name: "gemini",
    label: "Gemini",
    command: "agy",
    args: [],
    prompt: { kind: "flag", flag: "--print" },
  };

  test("hasFailures returns false only when every delegate exits 0 without timeout or spawn error", () => {
    const ok: DelegateResult = {
      provider: baseProvider,
      exitCode: 0,
      stdout: "9/10",
      stderr: "",
      timedOut: false,
      durationMs: 100,
    };
    expect(hasFailures([ok])).toBe(false);
    expect(hasFailures([ok, { ...ok, exitCode: 1 }])).toBe(true);
    expect(hasFailures([ok, { ...ok, timedOut: true }])).toBe(true);
    expect(hasFailures([ok, { ...ok, exitCode: null, spawnError: "boom" }])).toBe(true);
  });

  test("formatReport emits Markdown sections with status, stdout, and stderr only when non-empty", () => {
    const report = formatReport([
      {
        provider: baseProvider,
        exitCode: 0,
        stdout: "Score: 9/10\nLooks clean.",
        stderr: "",
        timedOut: false,
        durationMs: 1200,
      },
      {
        provider: geminiProvider,
        exitCode: 2,
        stdout: "partial",
        stderr: "auth warning",
        timedOut: false,
        durationMs: 500,
      },
      {
        provider: { ...geminiProvider, name: "slow", label: "Slow" },
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: true,
        durationMs: 10_000,
      },
      {
        provider: { ...geminiProvider, name: "broken", label: "Broken" },
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: "ENOENT",
        durationMs: 1,
      },
    ]);

    expect(report).toContain("## Claude Opus (claude)");
    expect(report).toContain("Status: ok");
    expect(report).toContain("Score: 9/10\nLooks clean.");
    expect(report).not.toMatch(/## Claude Opus \(claude\)[\s\S]*?### stderr[\s\S]*?## Gemini/);

    expect(report).toContain("## Gemini (gemini)");
    expect(report).toContain("Status: failed (exit 2)");
    expect(report).toContain("### stderr");
    expect(report).toContain("auth warning");

    expect(report).toContain("## Slow (slow)");
    expect(report).toContain("Status: timed out");

    expect(report).toContain("## Broken (broken)");
    expect(report).toContain("Status: error: ENOENT");
  });
});

describe("readPromptInput", () => {
  test("rejects immediately with UsageError when stdin is a TTY and no prompt flag is given", async () => {
    let stdinRead = false;
    await expect(
      readPromptInput(
        { mode: "run", timeoutSeconds: DEFAULT_TIMEOUT_SECONDS },
        {
          isTTY: true,
          readStdin: async () => {
            stdinRead = true;
            return "ignored";
          },
        },
      ),
    ).rejects.toThrow(UsageError);
    expect(stdinRead).toBe(false);
  });

  test("reads piped stdin when not a TTY and rejects whitespace-only stdin with UsageError", async () => {
    const prompt = await readPromptInput(
      { mode: "run", timeoutSeconds: DEFAULT_TIMEOUT_SECONDS },
      { isTTY: false, readStdin: async () => "review this" },
    );
    expect(prompt).toBe("review this");

    await expect(
      readPromptInput(
        { mode: "run", timeoutSeconds: DEFAULT_TIMEOUT_SECONDS },
        { isTTY: false, readStdin: async () => "   \n" },
      ),
    ).rejects.toThrow(UsageError);
  });
});
