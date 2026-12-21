import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  encodeArgv,
  formatDryRun,
  formatLaunchNotice,
  parseCliArgs,
  parseConfig,
  resolveConfigPath,
  selectAgent,
  type HarnessConfig,
  type SelectorDeps,
} from "../dot_config/agent-launcher/select";

function sequenceRng(values: number[]): () => number {
  let index = 0;
  return () => {
    const value = values[index];
    if (value === undefined) {
      throw new Error(`Unexpected RNG call #${index + 1}`);
    }
    index += 1;
    return value;
  };
}

function fakeWhich(available: string[]): (command: string) => string | null {
  const installed = new Set(available);
  return command => (installed.has(command) ? `/usr/bin/${command}` : null);
}

describe("parseConfig", () => {
  test("parses multi-harness TOML and defaults omitted model_flag and prompt_flag", () => {
    const harnesses = parseConfig(`
      [harnesses.agy]
      command = "agy"
      prompt_flag = "-i"
      models = ["gemini-4-neon-high", "claude-opus-5-5-high"]

      [harnesses.claude]
      command = "claude"
      model_flag = "-m"
      models = ["opus"]
    `);

    expect(harnesses).toEqual([
      {
        name: "agy",
        command: "agy",
        modelFlag: "--model",
        promptFlag: "-i",
        effortFlag: undefined,
        models: [{ name: "gemini-4-neon-high" }, { name: "claude-opus-5-5-high" }],
      },
      {
        name: "claude",
        command: "claude",
        modelFlag: "-m",
        promptFlag: undefined,
        effortFlag: undefined,
        models: [{ name: "opus" }],
      },
    ]);
  });

  test("parses the checked-in starter config with agy, claude, and pi", () => {
    const configPath = join(import.meta.dir, "..", "dot_config", "agent-launcher", "config.toml");
    const harnesses = parseConfig(readFileSync(configPath, "utf8"));
    const byName = new Map(harnesses.map(h => [h.name, h]));

    expect([...byName.keys()]).toEqual(["agy", "claude", "pi"]);
    expect(byName.get("agy")?.promptFlag).toBe("-i");
    expect(byName.get("agy")?.trustSettingsFlag).toBe("--settings");
    expect(byName.get("agy")?.trustedRoots).toEqual([
      "~/.local/share/chezmoi",
      "~/GitHub",
      "~/.cache/wt",
    ]);
    expect(byName.get("agy")?.models.length).toBeGreaterThan(0);
    expect(byName.get("claude")?.promptFlag).toBeUndefined();
    expect(byName.get("claude")?.models.length).toBeGreaterThan(0);
    expect(byName.get("pi")?.promptFlag).toBeUndefined();
    expect(byName.get("pi")?.models.length).toBeGreaterThan(0);
  });

  test("parses table model entries with effort alongside plain string models", () => {
    const [harness] = parseConfig(`
      [harnesses.claude]
      command = "claude"
      effort_flag = "--effort"
      models = [{ name = "fable", effort = "medium" }, "opus"]
    `);

    expect(harness?.effortFlag).toBe("--effort");
    expect(harness?.models).toEqual([{ name: "fable", effort: "medium" }, { name: "opus" }]);
  });

  test("accepts the fork settings that agent-fork reads and leaves the harness unchanged", () => {
    const [harness] = parseConfig(`
[harnesses.jetski]
command = "jetski"
fork_args = ["--conversation", "{id}"]
fork_input = "/fork"
session_record = "~/.local/state/agents/{pane}.json"
models = ["m"]
`);

    expect(harness).toEqual(parseConfig(`
[harnesses.jetski]
command = "jetski"
models = ["m"]
`)[0]);
  });

  test("rejects model effort without effort_flag and unknown model keys", () => {
    expect(() =>
      parseConfig(`
        [harnesses.claude]
        command = "claude"
        models = [{ name = "fable", effort = "medium" }]
      `),
    ).toThrow(/claude.*effort_flag/i);
    expect(() =>
      parseConfig(`
        [harnesses.claude]
        command = "claude"
        effort_flag = "--effort"
        models = [{ name = "fable", level = "medium" }]
      `),
    ).toThrow(/claude.*unknown.*level/i);
  });

  test("rejects malformed TOML and invalid harness schemas", () => {
    expect(() => parseConfig("[harnesses.broken")).toThrow(/TOML/i);
    expect(() => parseConfig("")).toThrow(/harnesses/i);
    expect(() => parseConfig("[harnesses]\n")).toThrow(/at least one harness/i);
    expect(() =>
      parseConfig(`
        [harnesses.agy]
        models = ["gemini"]
      `),
    ).toThrow(/agy.*command/i);
    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "   "
        models = ["gemini"]
      `),
    ).toThrow(/agy.*command/i);
    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        models = []
      `),
    ).toThrow(/agy.*models/i);
    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        models = ["gemini", ""]
      `),
    ).toThrow(/agy.*models/i);
    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        models = [42]
      `),
    ).toThrow(/agy.*models/i);
    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        model_flag = ""
        models = ["gemini"]
      `),
    ).toThrow(/agy.*model_flag/i);
    expect(() =>
      parseConfig(`
        [harness.agy]
        command = "agy"
        models = ["gemini"]
      `),
    ).toThrow(/unknown.*harness/i);
    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        promptFlag = "-i"
        models = ["gemini"]
      `),
    ).toThrow(/agy.*unknown.*promptFlag/i);
  });

  test("parses and validates trust_settings_flag and trusted_roots", () => {
    const [harness] = parseConfig(`
      [harnesses.agy]
      command = "agy"
      trust_settings_flag = "--settings"
      trusted_roots = ["~/GitHub", "~/.cache/wt"]
      models = ["gemini"]
    `);
    expect(harness?.trustSettingsFlag).toBe("--settings");
    expect(harness?.trustedRoots).toEqual(["~/GitHub", "~/.cache/wt"]);

    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        trusted_roots = ["~/GitHub"]
        models = ["gemini"]
      `),
    ).toThrow(/trust_settings_flag/i);

    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        trust_settings_flag = "--settings"
        models = ["gemini"]
      `),
    ).toThrow(/trusted_roots/i);

    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        trust_settings_flag = "--settings"
        trusted_roots = []
        models = ["gemini"]
      `),
    ).toThrow(/trusted_roots/i);

    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        trust_settings_flag = "--settings"
        trusted_roots = ["~/GitHub", "  "]
        models = ["gemini"]
      `),
    ).toThrow(/trusted_roots/i);
  });
});

describe("parseCliArgs", () => {
  test("parses empty args, prompt, dry-run, help, and end-of-options marker", () => {
    expect(parseCliArgs([])).toEqual({ mode: "launch", prompt: undefined });
    expect(parseCliArgs(["hello world"])).toEqual({ mode: "launch", prompt: "hello world" });
    expect(parseCliArgs(["--dry-run"])).toEqual({ mode: "dry-run", prompt: undefined });
    expect(parseCliArgs(["--dry-run", "hello"])).toEqual({ mode: "dry-run", prompt: "hello" });
    expect(parseCliArgs(["-h"])).toEqual({ mode: "help" });
    expect(parseCliArgs(["--help"])).toEqual({ mode: "help" });
    expect(parseCliArgs(["--", "-leading-dash\nline 2"])).toEqual({
      mode: "launch",
      prompt: "-leading-dash\nline 2",
    });
    expect(parseCliArgs(["--dry-run", "--", "--not-a-flag"])).toEqual({
      mode: "dry-run",
      prompt: "--not-a-flag",
    });
  });

  test("rejects unknown flags, empty prompts, and extra positional arguments", () => {
    expect(() => parseCliArgs(["--bogus"])).toThrow(/unknown option/i);
    expect(() => parseCliArgs(["-x"])).toThrow(/unknown option/i);
    expect(() => parseCliArgs([""])).toThrow(/empty/i);
    expect(() => parseCliArgs(["   "])).toThrow(/empty/i);
    expect(() => parseCliArgs(["one", "two"])).toThrow(/at most one prompt/i);
  });
});

describe("selectAgent", () => {
  const sampleHarnesses: HarnessConfig[] = [
    {
      name: "agy",
      command: "agy",
      modelFlag: "--model",
      promptFlag: "-i",
      models: [{ name: "gemini-4-neon-high" }, { name: "claude-opus-5-5-high" }],
    },
    {
      name: "claude",
      command: "claude",
      modelFlag: "--model",
      models: [{ name: "fable" }, { name: "opus" }, { name: "sonnet" }],
    },
    {
      name: "pi",
      command: "pi",
      modelFlag: "--model",
      models: [{ name: "openai-codex/gpt-6.3-astra" }],
    },
  ];

  test("skips harnesses missing from PATH and throws when none are installed", () => {
    const deps: SelectorDeps = {
      which: fakeWhich(["pi"]),
      rng: sequenceRng([0.5, 0.5]),
    };

    const selection = selectAgent(sampleHarnesses, undefined, deps);
    expect(selection.harness.name).toBe("pi");
    expect(selection.model).toBe("openai-codex/gpt-6.3-astra");

    expect(() =>
      selectAgent(sampleHarnesses, undefined, {
        which: fakeWhich([]),
        rng: sequenceRng([0]),
      }),
    ).toThrow(/no configured agent harnesses/i);
  });

  test("selects harness first uniformly regardless of model count and clamps boundary RNG values", () => {
    const uneven: HarnessConfig[] = [sampleHarnesses[1]!, sampleHarnesses[2]!];
    const whichAll = fakeWhich(["claude", "pi"]);

    const firstHalf = selectAgent(uneven, undefined, {
      which: whichAll,
      rng: sequenceRng([0.49, 0.0]),
    });
    expect(firstHalf.harness.name).toBe("claude");
    expect(firstHalf.model).toBe("fable");

    const secondHalf = selectAgent(uneven, undefined, {
      which: whichAll,
      rng: sequenceRng([0.5, 0.0]),
    });
    expect(secondHalf.harness.name).toBe("pi");
    expect(secondHalf.model).toBe("openai-codex/gpt-6.3-astra");

    const upperBound = selectAgent(uneven, undefined, {
      which: whichAll,
      rng: sequenceRng([0.0, 1.0]),
    });
    expect(upperBound.harness.name).toBe("claude");
    expect(upperBound.model).toBe("sonnet");

    const maxBound = selectAgent(uneven, undefined, {
      which: whichAll,
      rng: sequenceRng([0.9999999, 0.9999999]),
    });
    expect(maxBound.harness.name).toBe("pi");
    expect(maxBound.model).toBe("openai-codex/gpt-6.3-astra");
  });

  test("builds argv with omitted prompt, flagged prompt, and positional prompt", () => {
    const noPrompt = selectAgent(sampleHarnesses, undefined, {
      which: fakeWhich(["agy"]),
      rng: sequenceRng([0, 0]),
    });
    expect(noPrompt.argv).toEqual(["agy", "--model", "gemini-4-neon-high"]);

    const flaggedPrompt = selectAgent(sampleHarnesses, "read brief\nbegin", {
      which: fakeWhich(["agy"]),
      rng: sequenceRng([0, 0.9]),
    });
    expect(flaggedPrompt.argv).toEqual([
      "agy",
      "--model",
      "claude-opus-5-5-high",
      "-i",
      "read brief\nbegin",
    ]);

    const positionalPrompt = selectAgent(sampleHarnesses, "fix bug", {
      which: fakeWhich(["claude"]),
      rng: sequenceRng([0, 0.5]),
    });
    expect(positionalPrompt.argv).toEqual(["claude", "--model", "opus", "--", "fix bug"]);

    const dashPositionalPrompt = selectAgent(sampleHarnesses, "-fix\nline 2", {
      which: fakeWhich(["claude"]),
      rng: sequenceRng([0, 0.5]),
    });
    expect(dashPositionalPrompt.argv).toEqual(["claude", "--model", "opus", "--", "-fix\nline 2"]);
  });

  test("adds session-only trustedWorkspaces settings only when cwd is inside a trusted root", () => {
    const agyTrusted: HarnessConfig[] = [
      {
        name: "agy",
        command: "agy",
        modelFlag: "--model",
        promptFlag: "-i",
        trustSettingsFlag: "--settings",
        trustedRoots: ["~/.cache/wt", "~/GitHub"],
        models: [{ name: "gemini-4-neon-high" }],
      },
    ];

    const insideWorktree = selectAgent(agyTrusted, "start", {
      which: fakeWhich(["agy"]),
      rng: sequenceRng([0, 0]),
      homeDir: "/Users/eddie",
      cwd: "/Users/eddie/.cache/wt/my-feature",
      realpath: path => path,
    });
    expect(insideWorktree.argv).toEqual([
      "agy",
      "--model",
      "gemini-4-neon-high",
      "--settings",
      '{"trustedWorkspaces":["/Users/eddie/.cache/wt/my-feature"]}',
      "-i",
      "start",
    ]);

    const exactRoot = selectAgent(agyTrusted, undefined, {
      which: fakeWhich(["agy"]),
      rng: sequenceRng([0, 0]),
      homeDir: "/Users/eddie",
      cwd: "/Users/eddie/GitHub",
      realpath: path => path,
    });
    expect(exactRoot.argv).toEqual([
      "agy",
      "--model",
      "gemini-4-neon-high",
      "--settings",
      '{"trustedWorkspaces":["/Users/eddie/GitHub"]}',
    ]);

    const siblingPrefixTrap = selectAgent(agyTrusted, undefined, {
      which: fakeWhich(["agy"]),
      rng: sequenceRng([0, 0]),
      homeDir: "/Users/eddie",
      cwd: "/Users/eddie/GitHub-untrusted/repo",
      realpath: path => path,
    });
    expect(siblingPrefixTrap.argv).toEqual(["agy", "--model", "gemini-4-neon-high"]);

    const viaSymlink = selectAgent(agyTrusted, undefined, {
      which: fakeWhich(["agy"]),
      rng: sequenceRng([0, 0]),
      homeDir: "/Users/eddie",
      cwd: "/tmp/link-to-wt",
      realpath: path =>
        path === "/tmp/link-to-wt" ? "/Users/eddie/.cache/wt/real-branch" : path,
    });
    expect(viaSymlink.argv).toEqual([
      "agy",
      "--model",
      "gemini-4-neon-high",
      "--settings",
      '{"trustedWorkspaces":["/Users/eddie/.cache/wt/real-branch"]}',
    ]);
  });
});

describe("formatting, config path resolution, and argv encoding", () => {
  test("adds the effort flag before the prompt and reports effort in notice and dry-run", () => {
    const selection = selectAgent(
      [
        {
          name: "claude",
          command: "claude",
          modelFlag: "--model",
          effortFlag: "--effort",
          models: [{ name: "fable", effort: "medium" }],
        },
      ],
      "fix bug",
      { which: fakeWhich(["claude"]), rng: sequenceRng([0, 0]) },
    );

    expect(selection.argv).toEqual([
      "claude",
      "--model",
      "fable",
      "--effort",
      "medium",
      "--",
      "fix bug",
    ]);
    expect(formatLaunchNotice(selection)).toBe("a: claude (fable medium)");
    expect(formatDryRun(selection)).toContain("effort: medium");
  });

  test("formats launch notice and dry-run output with shell quoting", () => {
    const selection = selectAgent(
      [
        {
          name: "agy",
          command: "agy",
          modelFlag: "--model",
          promptFlag: "-i",
          models: [{ name: "gemini-4-neon-high" }],
        },
      ],
      "fix 'this'\nnow",
      { which: fakeWhich(["agy"]), rng: sequenceRng([0, 0]) },
    );

    expect(formatLaunchNotice(selection)).toBe("a: agy (gemini-4-neon-high)");
    const dryRun = formatDryRun(selection);
    expect(dryRun).toContain("harness: agy");
    expect(dryRun).toContain("model: gemini-4-neon-high");
    expect(dryRun).toContain("command: agy --model gemini-4-neon-high -i 'fix '\\''this'\\''\nnow'");
  });

  test("resolves config path preferring AGENT_LAUNCHER_CONFIG then XDG_CONFIG_HOME then home", () => {
    expect(
      resolveConfigPath(
        { AGENT_LAUNCHER_CONFIG: "/custom/agents.toml", XDG_CONFIG_HOME: "/xdg" },
        "/home/eddie",
      ),
    ).toBe("/custom/agents.toml");
    expect(resolveConfigPath({ XDG_CONFIG_HOME: "/xdg" }, "/home/eddie")).toBe(
      "/xdg/agent-launcher/config.toml",
    );
    expect(resolveConfigPath({}, "/home/eddie")).toBe(
      "/home/eddie/.config/agent-launcher/config.toml",
    );
  });

  test("encodes argv tokens with NUL terminators preserving spaces and newlines", () => {
    expect(encodeArgv(["agy", "--model", "gemini-4-neon-high", "-i", "line 1\nline 2"])).toBe(
      "agy\0--model\0gemini-4-neon-high\0-i\0line 1\nline 2\0",
    );
  });
});
