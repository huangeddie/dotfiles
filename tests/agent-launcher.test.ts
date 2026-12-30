import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildArgv,
  createFileSessionStore,
  encodeArgv,
  formatDryRun,
  formatLaunchNotice,
  formatList,
  parseCliArgs,
  parseConfig,
  recordSession,
  resolveConfigPath,
  resolveStateDir,
  selectAgent,
  shouldRecordSession,
  triggerQuotaCheck,
  type HarnessConfig,
  type SelectorDeps,
  type SessionRecord,
  type SessionStore,
} from "../dot_config/agent-launcher/select";

function fakeSessionStore(initial: Record<string, SessionRecord> = {}): {
  store: SessionStore;
  records: Map<string, SessionRecord>;
} {
  const records = new Map<string, SessionRecord>(Object.entries(initial));
  return {
    records,
    store: {
      read: cwd => records.get(cwd),
      write: record => {
        records.set(record.cwd, record);
      },
    },
  };
}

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
      print_prompt_flag = "-p"
      continue_flag = "-c"
      models = ["gemini-4-neon-high", "claude-opus-5-5-high"]

      [harnesses.claude]
      command = "claude"
      model_flag = "-m"
      print_flag = "-p"
      continue_flag = "-c"
      models = ["opus"]
    `);

    expect(harnesses).toEqual([
      {
        name: "agy",
        command: "agy",
        modelFlag: "--model",
        promptFlag: "-i",
        printFlag: undefined,
        printPromptFlag: "-p",
        continueFlag: "-c",
        effortFlag: undefined,
        models: [{ name: "gemini-4-neon-high" }, { name: "claude-opus-5-5-high" }],
      },
      {
        name: "claude",
        command: "claude",
        modelFlag: "-m",
        promptFlag: undefined,
        printFlag: "-p",
        printPromptFlag: undefined,
        continueFlag: "-c",
        effortFlag: undefined,
        models: [{ name: "opus" }],
      },
    ]);
  });

  test("rejects conflicting or blank print_flag, print_prompt_flag, and continue_flag", () => {
    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        print_flag = "-p"
        print_prompt_flag = "-p"
        models = ["gemini"]
      `),
    ).toThrow(/print_flag.*print_prompt_flag/i);

    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        print_flag = "   "
        models = ["gemini"]
      `),
    ).toThrow(/agy.*print_flag/i);

    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        print_prompt_flag = ""
        models = ["gemini"]
      `),
    ).toThrow(/agy.*print_prompt_flag/i);

    expect(() =>
      parseConfig(`
        [harnesses.agy]
        command = "agy"
        continue_flag = "  "
        models = ["gemini"]
      `),
    ).toThrow(/agy.*continue_flag/i);

    for (const value of ["[]", '["resume", " "]', '["resume", 1]']) {
      expect(() =>
        parseConfig(`
          [harnesses.codex]
          command = "codex"
          continue_flag = ${value}
          models = ["gpt"]
        `),
      ).toThrow(/codex.*continue_flag/i);
    }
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

  test("rejects read_only_args that are not a non-empty array of strings", () => {
    for (const bad of ['"--plan"', "[]", '["--plan", ""]']) {
      expect(() =>
        parseConfig(`
          [harnesses.x]
          command = "x"
          read_only_args = ${bad}
          models = ["m"]
        `),
      ).toThrow(/read_only_args/);
    }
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
  test("parses interactive, one-shot, continue, dry-run, help, and end-of-options marker", () => {
    expect(parseCliArgs([])).toEqual({
      mode: "launch",
      interactive: true,
      continueSession: false,
      prompt: undefined,
    });
    expect(parseCliArgs(["dispatch all open tasks"])).toEqual({
      mode: "launch",
      interactive: false,
      continueSession: false,
      prompt: "dispatch all open tasks",
    });
    expect(parseCliArgs(["-i", "read brief"])).toEqual({
      mode: "launch",
      interactive: true,
      continueSession: false,
      prompt: "read brief",
    });
    expect(parseCliArgs(["--interactive", "read brief"])).toEqual({
      mode: "launch",
      interactive: true,
      continueSession: false,
      prompt: "read brief",
    });
    expect(parseCliArgs(["-c"])).toEqual({
      mode: "launch",
      interactive: true,
      continueSession: true,
      prompt: undefined,
    });
    expect(parseCliArgs(["--continue"])).toEqual({
      mode: "launch",
      interactive: true,
      continueSession: true,
      prompt: undefined,
    });
    expect(parseCliArgs(["-c", "keep going"])).toEqual({
      mode: "launch",
      interactive: false,
      continueSession: true,
      prompt: "keep going",
    });
    expect(parseCliArgs(["-c", "-i", "keep going"])).toEqual({
      mode: "launch",
      interactive: true,
      continueSession: true,
      prompt: "keep going",
    });
    expect(parseCliArgs(["-i", "-c", "keep going"])).toEqual({
      mode: "launch",
      interactive: true,
      continueSession: true,
      prompt: "keep going",
    });
    expect(parseCliArgs(["--dry-run"])).toEqual({
      mode: "dry-run",
      interactive: true,
      continueSession: false,
      prompt: undefined,
    });
    expect(parseCliArgs(["--dry-run", "hello"])).toEqual({
      mode: "dry-run",
      interactive: false,
      continueSession: false,
      prompt: "hello",
    });
    expect(parseCliArgs(["--dry-run", "-i", "hello"])).toEqual({
      mode: "dry-run",
      interactive: true,
      continueSession: false,
      prompt: "hello",
    });
    expect(parseCliArgs(["-i", "--dry-run", "hello"])).toEqual({
      mode: "dry-run",
      interactive: true,
      continueSession: false,
      prompt: "hello",
    });
    expect(parseCliArgs(["--dry-run", "-c"])).toEqual({
      mode: "dry-run",
      interactive: true,
      continueSession: true,
      prompt: undefined,
    });
    expect(parseCliArgs(["-h"])).toEqual({ mode: "help" });
    expect(parseCliArgs(["--help"])).toEqual({ mode: "help" });
    expect(parseCliArgs(["--", "-i"])).toEqual({
      mode: "launch",
      interactive: false,
      continueSession: false,
      prompt: "-i",
    });
    expect(parseCliArgs(["--", "-c"])).toEqual({
      mode: "launch",
      interactive: false,
      continueSession: false,
      prompt: "-c",
    });
    expect(parseCliArgs(["-i", "--", "-leading-dash\nline 2"])).toEqual({
      mode: "launch",
      interactive: true,
      continueSession: false,
      prompt: "-leading-dash\nline 2",
    });
    expect(parseCliArgs(["--dry-run", "--", "--not-a-flag"])).toEqual({
      mode: "dry-run",
      interactive: false,
      continueSession: false,
      prompt: "--not-a-flag",
    });
  });

  test("fast flags work before or after a prompt and stay literal after --", () => {
    expect(parseCliArgs(["-f"])).toMatchObject({ fast: true, interactive: true });
    expect(parseCliArgs(["dispatch open", "--fast"])).toMatchObject({
      fast: true, interactive: false, prompt: "dispatch open",
    });
    const literal = parseCliArgs(["--", "--fast"]);
    expect(literal.prompt).toBe("--fast");
    expect(literal.fast).toBeFalsy();
  });

  test("parses --list alone and rejects it with a prompt or other options", () => {
    expect(parseCliArgs(["--list"])).toEqual({ mode: "list" });
    for (const extra of ["-c", "--fast", "--dry-run", "fix it"]) {
      expect(() => parseCliArgs(["--list", extra])).toThrow(/--list takes no other/);
    }
  });

  test("rejects unknown flags, -i without prompt, empty prompts, and extra positional arguments", () => {
    expect(() => parseCliArgs(["--bogus"])).toThrow(/unknown option/i);
    expect(() => parseCliArgs(["-x"])).toThrow(/unknown option/i);
    expect(() => parseCliArgs(["-i"])).toThrow(/interactive.*prompt/i);
    expect(() => parseCliArgs(["--interactive"])).toThrow(/interactive.*prompt/i);
    expect(() => parseCliArgs(["-c", "-i"])).toThrow(/interactive.*prompt/i);
    expect(() => parseCliArgs(["--dry-run", "-i"])).toThrow(/interactive.*prompt/i);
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
      printPromptFlag: "-p",
      continueFlag: "-c",
      models: [{ name: "gemini-4-neon-high" }, { name: "claude-opus-5-5-high" }],
    },
    {
      name: "claude",
      command: "claude",
      modelFlag: "--model",
      printFlag: "-p",
      continueFlag: "-c",
      models: [{ name: "fable" }, { name: "opus" }, { name: "sonnet" }],
    },
    {
      name: "pi",
      command: "pi",
      modelFlag: "--model",
      printFlag: "-p",
      continueFlag: "-c",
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

  test("builds argv for omitted prompt, one-shot print prompt, and explicit interactive prompt", () => {
    const noPrompt = selectAgent(sampleHarnesses, undefined, {
      which: fakeWhich(["agy"]),
      rng: sequenceRng([0, 0]),
    });
    expect(noPrompt.argv).toEqual(["agy", "--model", "gemini-4-neon-high"]);

    const oneShotPromptFlag = selectAgent(sampleHarnesses, "dispatch all open tasks", {
      which: fakeWhich(["agy"]),
      rng: sequenceRng([0, 0.9]),
    });
    expect(oneShotPromptFlag.argv).toEqual([
      "agy",
      "--model",
      "claude-opus-5-5-high",
      "-p",
      "dispatch all open tasks",
    ]);

    const oneShotPrintFlag = selectAgent(sampleHarnesses, "-fix\nline 2", {
      which: fakeWhich(["claude"]),
      rng: sequenceRng([0, 0.5]),
    });
    expect(oneShotPrintFlag.argv).toEqual([
      "claude",
      "--model",
      "opus",
      "-p",
      "--",
      "-fix\nline 2",
    ]);

    const interactiveFlaggedPrompt = selectAgent(
      sampleHarnesses,
      "read brief\nbegin",
      {
        which: fakeWhich(["agy"]),
        rng: sequenceRng([0, 0.9]),
      },
      { interactive: true },
    );
    expect(interactiveFlaggedPrompt.argv).toEqual([
      "agy",
      "--model",
      "claude-opus-5-5-high",
      "-i",
      "read brief\nbegin",
    ]);

    const interactivePositionalPrompt = selectAgent(
      sampleHarnesses,
      "-fix\nline 2",
      {
        which: fakeWhich(["claude"]),
        rng: sequenceRng([0, 0.5]),
      },
      { interactive: true },
    );
    expect(interactivePositionalPrompt.argv).toEqual([
      "claude",
      "--model",
      "opus",
      "--",
      "-fix\nline 2",
    ]);
  });

  test("fast launches select Codex with a fast profile while ordinary launches retain their profile", () => {
    const config = join(import.meta.dir, "..", "dot_config", "agent-launcher", "config.toml");
    const harnesses = parseConfig(readFileSync(config, "utf8"));
    const deps = {
      which: fakeWhich(["agy", "claude", "codex"]),
      rng: () => 0,
    };
    const fast = selectAgent(harnesses, "dispatch open", deps, { fast: true });
    expect(fast.argv).toEqual([
      "codex", "--model", expect.any(String), "--profile", "high-fast",
      "exec", "--skip-git-repo-check", "--", "dispatch open",
    ]);
    expect(selectAgent(harnesses, undefined, deps, { fast: true }).argv).toEqual([
      "codex", "--model", expect.any(String), "--profile", "high-fast",
    ]);
    const codexOnly = { ...deps, which: fakeWhich(["codex"]) };
    expect(selectAgent(harnesses, undefined, codexOnly).argv).toEqual([
      "codex", "--model", expect.any(String), "--profile", "high",
    ]);
  });

  test("fast mode refuses unsupported agents instead of launching at normal speed or switching on continue", () => {
    const { store } = fakeSessionStore({
      "/work": { cwd: "/work", harness: "agy", model: "gemini-4-neon-high", updatedAt: "2026-12-29" },
    });
    const deps: SelectorDeps = {
      which: fakeWhich(["agy", "claude"]),
      rng: sequenceRng([0, 0]),
      cwd: "/work",
      realpath: p => p,
      sessionStore: store,
    };
    expect(() => selectAgent(sampleHarnesses, "go", deps, { fast: true })).toThrow(/fast mode/i);
    expect(() =>
      selectAgent(sampleHarnesses, undefined, deps, { fast: true, continueSession: true }),
    ).toThrow(/agy.*fast mode/i);
  });

  test("skips harnesses without one-shot config in one-shot mode while keeping them for interactive", () => {
    const mixed: HarnessConfig[] = [
      {
        name: "interactive-only",
        command: "interactive-only",
        modelFlag: "--model",
        models: [{ name: "m1" }],
      },
      {
        name: "claude",
        command: "claude",
        modelFlag: "--model",
        printFlag: "-p",
        models: [{ name: "opus" }],
      },
    ];

    const oneShot = selectAgent(mixed, "summarize", {
      which: fakeWhich(["interactive-only", "claude"]),
      rng: sequenceRng([0, 0]),
    });
    expect(oneShot.harness.name).toBe("claude");
    expect(oneShot.argv).toEqual(["claude", "--model", "opus", "-p", "--", "summarize"]);

    const interactive = selectAgent(
      mixed,
      undefined,
      {
        which: fakeWhich(["interactive-only", "claude"]),
        rng: sequenceRng([0, 0]),
      },
      { interactive: true },
    );
    expect(interactive.harness.name).toBe("interactive-only");

    expect(() =>
      selectAgent([mixed[0]!], "summarize", {
        which: fakeWhich(["interactive-only"]),
        rng: sequenceRng([0]),
      }),
    ).toThrow(/one-shot/i);
  });

  test("continues the recorded harness, model, and effort for canonical cwd and composes with prompts", () => {
    const harnessesWithEffort: HarnessConfig[] = [
      sampleHarnesses[0]!,
      {
        ...sampleHarnesses[1]!,
        effortFlag: "--effort",
        models: [
          { name: "fable", effort: "medium" },
          { name: "opus", effort: "high" },
        ],
      },
    ];
    const { store } = fakeSessionStore({
      "/Users/eddie/.cache/wt/my-feature": {
        cwd: "/Users/eddie/.cache/wt/my-feature",
        harness: "claude",
        model: "opus",
        effort: "high",
        updatedAt: "2026-12-23T19:00:00.000Z",
      },
    });
    const baseDeps: SelectorDeps = {
      which: fakeWhich(["agy", "claude"]),
      rng: sequenceRng([]),
      cwd: "/tmp/link-to-feature",
      realpath: p => (p === "/tmp/link-to-feature" ? "/Users/eddie/.cache/wt/my-feature" : p),
      sessionStore: store,
    };

    const resumed = selectAgent(harnessesWithEffort, undefined, baseDeps, {
      interactive: true,
      continueSession: true,
    });
    expect(resumed.harness.name).toBe("claude");
    expect(resumed.model).toBe("opus");
    expect(resumed.effort).toBe("high");
    expect(resumed.argv).toEqual(["claude", "--model", "opus", "--effort", "high", "-c"]);

    const resumedOneShot = selectAgent(harnessesWithEffort, "continue step 3", baseDeps, {
      interactive: false,
      continueSession: true,
    });
    expect(resumedOneShot.argv).toEqual([
      "claude",
      "--model",
      "opus",
      "--effort",
      "high",
      "-p",
      "-c",
      "--",
      "continue step 3",
    ]);

    const resumedInteractivePrompt = selectAgent(
      harnessesWithEffort,
      "continue step 3",
      baseDeps,
      {
        interactive: true,
        continueSession: true,
      },
    );
    expect(resumedInteractivePrompt.argv).toEqual([
      "claude",
      "--model",
      "opus",
      "--effort",
      "high",
      "-c",
      "--",
      "continue step 3",
    ]);
  });

  test("places subcommand-style print flags before continue flags", () => {
    const codex: HarnessConfig = {
      name: "codex",
      command: "codex",
      modelFlag: "--model",
      printFlag: ["exec", "--skip-git-repo-check"],
      continueFlag: ["resume", "--last"],
      models: [{ name: "gpt" }],
    };
    const { store } = fakeSessionStore({
      "/work": { cwd: "/work", harness: "codex", model: "gpt", updatedAt: "2026-12-25T00:00:00.000Z" },
    });
    const deps: SelectorDeps = {
      which: fakeWhich(["codex"]),
      rng: sequenceRng([]),
      cwd: "/work",
      realpath: p => p,
      sessionStore: store,
    };
    const argv = (interactive: boolean) =>
      selectAgent([codex], "go", deps, { interactive, continueSession: true }).argv;

    expect(argv(false)).toEqual([
      "codex", "--model", "gpt", "exec", "--skip-git-repo-check", "resume", "--last", "--", "go",
    ]);
    expect(argv(true)).toEqual(["codex", "--model", "gpt", "resume", "--last", "--", "go"]);
  });

  test("continue falls back to a configured model on the same harness when the recorded model was retired", () => {
    const { store } = fakeSessionStore({
      "/work/repo": {
        cwd: "/work/repo",
        harness: "agy",
        model: "retired-model",
        updatedAt: "2026-12-23T19:00:00.000Z",
      },
    });

    const resumed = selectAgent(
      sampleHarnesses,
      undefined,
      {
        which: fakeWhich(["agy", "claude"]),
        rng: sequenceRng([0.9]),
        cwd: "/work/repo",
        realpath: p => p,
        sessionStore: store,
      },
      { interactive: true, continueSession: true },
    );
    expect(resumed.harness.name).toBe("agy");
    expect(resumed.model).toBe("claude-opus-5-5-high");
    expect(resumed.argv).toEqual(["agy", "--model", "claude-opus-5-5-high", "-c"]);
  });

  test("continue throws clearly when unrecorded, unconfigured, missing from PATH, or lacking flags", () => {
    const emptyStore = fakeSessionStore().store;
    expect(() =>
      selectAgent(
        sampleHarnesses,
        undefined,
        {
          which: fakeWhich(["agy"]),
          rng: sequenceRng([]),
          cwd: "/work/fresh",
          realpath: p => p,
          sessionStore: emptyStore,
        },
        { interactive: true, continueSession: true },
      ),
    ).toThrow(/no previous session recorded/i);

    const removedHarnessStore = fakeSessionStore({
      "/work/repo": {
        cwd: "/work/repo",
        harness: "old-cli",
        model: "m1",
        updatedAt: "2026-12-23T19:00:00.000Z",
      },
    }).store;
    expect(() =>
      selectAgent(
        sampleHarnesses,
        undefined,
        {
          which: fakeWhich(["agy"]),
          rng: sequenceRng([]),
          cwd: "/work/repo",
          realpath: p => p,
          sessionStore: removedHarnessStore,
        },
        { interactive: true, continueSession: true },
      ),
    ).toThrow(/old-cli.*no longer configured/i);

    const claudeStore = fakeSessionStore({
      "/work/repo": {
        cwd: "/work/repo",
        harness: "claude",
        model: "opus",
        updatedAt: "2026-12-23T19:00:00.000Z",
      },
    }).store;
    expect(() =>
      selectAgent(
        sampleHarnesses,
        undefined,
        {
          which: fakeWhich(["agy"]),
          rng: sequenceRng([]),
          cwd: "/work/repo",
          realpath: p => p,
          sessionStore: claudeStore,
        },
        { interactive: true, continueSession: true },
      ),
    ).toThrow(/claude.*not found on PATH/i);

    const noContinueHarness: HarnessConfig[] = [
      {
        name: "claude",
        command: "claude",
        modelFlag: "--model",
        models: [{ name: "opus" }],
      },
    ];
    expect(() =>
      selectAgent(
        noContinueHarness,
        undefined,
        {
          which: fakeWhich(["claude"]),
          rng: sequenceRng([]),
          cwd: "/work/repo",
          realpath: p => p,
          sessionStore: claudeStore,
        },
        { interactive: true, continueSession: true },
      ),
    ).toThrow(/claude.*continue_flag/i);

    const noPrintHarness: HarnessConfig[] = [
      {
        name: "claude",
        command: "claude",
        modelFlag: "--model",
        continueFlag: "-c",
        models: [{ name: "opus" }],
      },
    ];
    expect(() =>
      selectAgent(
        noPrintHarness,
        "keep going",
        {
          which: fakeWhich(["claude"]),
          rng: sequenceRng([]),
          cwd: "/work/repo",
          realpath: p => p,
          sessionStore: claudeStore,
        },
        { interactive: false, continueSession: true },
      ),
    ).toThrow(/claude.*one-shot/i);
  });

  test("adds session-only trustedWorkspaces settings only when cwd is inside a trusted root", () => {
    const agyTrusted: HarnessConfig[] = [
      {
        name: "agy",
        command: "agy",
        modelFlag: "--model",
        promptFlag: "-i",
        printPromptFlag: "-p",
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
      "-p",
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

describe("buildArgv", () => {
  test("read-only calls drop trust settings and refuse harnesses without read_only_args", () => {
    const [guarded, open] = parseConfig(`
      [harnesses.guarded]
      command = "guarded"
      print_prompt_flag = "-p"
      trust_settings_flag = "--settings"
      trusted_roots = ["/repo"]
      read_only_args = ["--settings", "deny-writes"]
      models = ["m"]

      [harnesses.open]
      command = "open"
      print_flag = "-p"
      models = ["m"]
    `);
    const deps = { cwd: "/repo", homeDir: "/home/user", realpath: (path: string) => path };
    const options = { prompt: "review", oneShot: true, readOnly: true };

    expect(buildArgv(guarded!, guarded!.models[0]!, options, deps)).toEqual([
      "guarded", "--model", "m", "--settings", "deny-writes", "-p", "review",
    ]);
    expect(() => buildArgv(open!, open!.models[0]!, options, deps)).toThrow(/read_only_args/);
  });
});

describe("formatting, config path resolution, session store, and argv encoding", () => {
  test("adds the effort flag before the prompt and reports effort in notice and dry-run", () => {
    const selection = selectAgent(
      [
        {
          name: "claude",
          command: "claude",
          modelFlag: "--model",
          effortFlag: "--effort",
          printFlag: "-p",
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
      "-p",
      "--",
      "fix bug",
    ]);
    expect(formatLaunchNotice(selection)).toBe("a: claude (fable medium)");
    expect(formatDryRun(selection)).toContain("effort: medium");
  });

  test("formatList shows every harness with its models and whether its CLI is installed", () => {
    const harnesses = parseConfig(`
      [harnesses.one]
      command = "one-cli"
      effort_flag = "--effort"
      models = [{ name = "a", effort = "high" }, "b"]

      [harnesses.two]
      command = "two-cli"
      models = ["c"]
    `);

    expect(formatList(harnesses, fakeWhich(["one-cli"]))).toBe(
      "one\ta high, b\tone-cli\tavailable\ntwo\tc\ttwo-cli\tmissing",
    );
  });

  test("formats launch notice and dry-run output with shell quoting", () => {
    const selection = selectAgent(
      [
        {
          name: "agy",
          command: "agy",
          modelFlag: "--model",
          promptFlag: "-i",
          printPromptFlag: "-p",
          models: [{ name: "gemini-4-neon-high" }],
        },
      ],
      "fix 'this'\nnow",
      { which: fakeWhich(["agy"]), rng: sequenceRng([0, 0]) },
      { interactive: true },
    );

    expect(formatLaunchNotice(selection)).toBe("a: agy (gemini-4-neon-high)");
    const dryRun = formatDryRun(selection);
    expect(dryRun).toContain("harness: agy");
    expect(dryRun).toContain("model: gemini-4-neon-high");
    expect(dryRun).toContain("command: agy --model gemini-4-neon-high -i 'fix '\\''this'\\''\nnow'");
  });

  test("records only interactive launches, never one-shot, dry-run, or help", () => {
    expect(
      shouldRecordSession({
        mode: "launch",
        interactive: true,
        continueSession: false,
        prompt: undefined,
      }),
    ).toBe(true);
    expect(
      shouldRecordSession({
        mode: "launch",
        interactive: true,
        continueSession: false,
        prompt: "read brief",
      }),
    ).toBe(true);
    expect(
      shouldRecordSession({
        mode: "launch",
        interactive: true,
        continueSession: true,
        prompt: undefined,
      }),
    ).toBe(true);
    expect(
      shouldRecordSession({
        mode: "launch",
        interactive: false,
        continueSession: false,
        prompt: "dispatch all open tasks",
      }),
    ).toBe(false);
    expect(
      shouldRecordSession({
        mode: "launch",
        interactive: false,
        continueSession: true,
        prompt: "follow up",
      }),
    ).toBe(false);
    expect(
      shouldRecordSession({
        mode: "dry-run",
        interactive: true,
        continueSession: false,
        prompt: undefined,
      }),
    ).toBe(false);
    expect(shouldRecordSession({ mode: "help" })).toBe(false);
  });

  test("resolves state dir preferring AGENT_LAUNCHER_STATE_DIR then XDG_STATE_HOME then home", () => {
    expect(
      resolveStateDir(
        { AGENT_LAUNCHER_STATE_DIR: "/custom/state", XDG_STATE_HOME: "/xdg-state" },
        "/home/eddie",
      ),
    ).toBe("/custom/state");
    expect(resolveStateDir({ XDG_STATE_HOME: "/xdg-state" }, "/home/eddie")).toBe(
      "/xdg-state/agent-launcher/sessions",
    );
    expect(resolveStateDir({}, "/home/eddie")).toBe(
      "/home/eddie/.local/state/agent-launcher/sessions",
    );
  });

  test("persists and isolates per-directory session records and rejects corrupt JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-launcher-state-"));
    try {
      const store = createFileSessionStore(dir);
      expect(store.read("/work/alpha")).toBeUndefined();

      const alpha: SessionRecord = {
        cwd: "/work/alpha",
        harness: "agy",
        model: "gemini-4-neon-high",
        updatedAt: "2026-12-23T19:00:00.000Z",
      };
      const beta: SessionRecord = {
        cwd: "/work/beta",
        harness: "claude",
        model: "opus",
        effort: "high",
        updatedAt: "2026-12-23T19:01:00.000Z",
      };
      store.write(alpha);
      store.write(beta);

      expect(store.read("/work/alpha")).toEqual(alpha);
      expect(store.read("/work/beta")).toEqual(beta);

      // Corrupt the alpha file and confirm read surfaces a clear error.
      const files = new Bun.Glob("*.json").scanSync({ cwd: dir });
      for (const file of files) {
        writeFileSync(join(dir, file), "{not-valid-json", "utf8");
      }
      expect(() => store.read("/work/alpha")).toThrow(/corrupt session state/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("recordSession warns instead of throwing when state storage is unwritable", () => {
    const warnings: string[] = [];
    const brokenStore: SessionStore = {
      read: () => undefined,
      write: () => {
        throw new Error("EACCES: permission denied");
      },
    };
    const record: SessionRecord = {
      cwd: "/work/alpha",
      harness: "agy",
      model: "gemini-4-neon-high",
      updatedAt: "2026-12-23T19:00:00.000Z",
    };

    expect(() => recordSession(brokenStore, record, msg => warnings.push(msg))).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/warning.*session state.*EACCES/i);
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

  test("triggerQuotaCheck spawns tokens --record for the harness with 900s freshness and ignores missing or broken tokens", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const triggered = triggerQuotaCheck("claude", {
      which: cmd => (cmd === "tokens" ? "/usr/local/bin/tokens" : null),
      spawn: (command, args) => {
        calls.push({ command, args });
      },
    });
    expect(triggered).toBe(true);
    expect(calls).toEqual([
      {
        command: "/usr/local/bin/tokens",
        args: ["--record", "--harness", "claude", "--if-older-than", "900"],
      },
    ]);

    let spawnedWhenMissing = false;
    expect(
      triggerQuotaCheck("claude", {
        which: () => null,
        spawn: () => {
          spawnedWhenMissing = true;
        },
      }),
    ).toBe(false);
    expect(spawnedWhenMissing).toBe(false);

    expect(
      triggerQuotaCheck("claude", {
        which: () => "/usr/local/bin/tokens",
        spawn: () => {
          throw new Error("EACCES");
        },
      }),
    ).toBe(false);
  });
});
