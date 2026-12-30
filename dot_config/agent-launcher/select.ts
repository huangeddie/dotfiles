import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export interface ModelConfig {
  name: string;
  effort?: string;
}

/** One argv token, or several for CLIs that use subcommands (`resume --last`). */
export type Flag = string | string[];

export interface HarnessConfig {
  name: string;
  command: string;
  modelFlag: string;
  promptFlag?: string;
  printFlag?: Flag;
  printPromptFlag?: string;
  continueFlag?: Flag;
  effortFlag?: string;
  fastProfile?: string;
  trustSettingsFlag?: string;
  trustedRoots?: string[];
  readOnlyArgs?: string[];
  models: ModelConfig[];
}

export interface Selection {
  harness: HarnessConfig;
  model: string;
  effort?: string;
  argv: string[];
}

export interface ParsedArgs extends SelectOptions {
  mode: "launch" | "dry-run" | "list" | "help";
  prompt?: string;
}

export interface SessionRecord {
  cwd: string;
  harness: string;
  model: string;
  effort?: string;
  updatedAt: string;
}

export interface SessionStore {
  read: (canonicalCwd: string) => SessionRecord | undefined;
  write: (record: SessionRecord) => void;
}

export interface SelectOptions {
  interactive?: boolean;
  continueSession?: boolean;
  fast?: boolean;
}

export interface SelectorDeps {
  which: (command: string) => string | null;
  rng: () => number;
  cwd?: string;
  homeDir?: string;
  realpath?: (path: string) => string;
  sessionStore?: SessionStore;
}

export interface ArgvOptions {
  /** A one-shot call without a prompt leaves its delivery (stdin or flag) to the caller. */
  prompt?: string;
  oneShot?: boolean;
  continueSession?: boolean;
  readOnly?: boolean;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

const USAGE_TEXT = [
  "Usage: a [--list] [--dry-run] [-c|--continue] [-f|--fast] [-i|--interactive] [--] [prompt]",
  "",
  "Launch a random installed AI coding harness and model from TOML config.",
  "With no prompt, starts an interactive session.",
  "With a prompt, runs a non-interactive one-shot call (use -i to keep interactive).",
  "",
  "Options:",
  "  -c, --continue     Continue the last interactive session recorded for this directory",
  "  -f, --fast         Use a configured fast profile for this launch (may increase usage)",
  "  -i, --interactive  Start an interactive session with the given initial prompt",
  "  --list             List the configured harnesses, their models, and PATH availability",
  "  --dry-run          Print the selected harness, model, and command without launching",
  "  -h, --help         Show this help message",
  "",
  "Environment:",
  "  AGENT_LAUNCHER_CONFIG     Override config path (default: $XDG_CONFIG_HOME/agent-launcher/config.toml)",
  "  AGENT_LAUNCHER_STATE_DIR  Override session state dir (default: $XDG_STATE_HOME/agent-launcher/sessions)",
].join("\n");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid config: ${label} must be a non-empty string`);
  }
  return value.trim();
}

function requireFlag(value: unknown, label: string): Flag {
  if (!Array.isArray(value)) {
    return requireNonEmptyString(value, label);
  }
  if (value.length === 0) {
    throw new Error(`Invalid config: ${label} must not be an empty array`);
  }
  return value.map((item, idx) => requireNonEmptyString(item, `${label}[${idx}]`));
}

const ALLOWED_ROOT_KEYS = new Set(["harnesses"]);
const ALLOWED_HARNESS_KEYS = new Set([
  "command",
  "model_flag",
  "prompt_flag",
  "print_flag",
  "print_prompt_flag",
  "continue_flag",
  "effort_flag",
  "fast_profile",
  "trust_settings_flag",
  "trusted_roots",
  "read_only_args",
  "models",
  // Read by agent-fork, not by the launcher.
  "fork_args",
  "fork_input",
  "session_record",
]);
const ALLOWED_MODEL_KEYS = new Set(["name", "effort"]);

function parseModel(raw: unknown, label: string, effortFlag: string | undefined): ModelConfig {
  if (!isPlainObject(raw)) {
    return { name: requireNonEmptyString(raw, label) };
  }

  const unknownKeys = Object.keys(raw).filter(key => !ALLOWED_MODEL_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new Error(`Invalid config: ${label} has unknown key(s): ${unknownKeys.join(", ")}`);
  }

  const name = requireNonEmptyString(raw.name, `${label}.name`);
  if (raw.effort === undefined) {
    return { name };
  }
  if (effortFlag === undefined) {
    throw new Error(`Invalid config: ${label}.effort requires the harness to set effort_flag`);
  }
  return { name, effort: requireNonEmptyString(raw.effort, `${label}.effort`) };
}

export function parseConfig(tomlSource: string): HarnessConfig[] {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(tomlSource);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid TOML config: ${detail}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error("Invalid config: missing [harnesses] table");
  }

  const unknownRootKeys = Object.keys(parsed).filter(key => !ALLOWED_ROOT_KEYS.has(key));
  if (unknownRootKeys.length > 0) {
    throw new Error(`Invalid config: unknown top-level key(s): ${unknownRootKeys.join(", ")}`);
  }

  if (!isPlainObject(parsed.harnesses)) {
    throw new Error("Invalid config: missing [harnesses] table");
  }

  const entries = Object.entries(parsed.harnesses);
  if (entries.length === 0) {
    throw new Error("Invalid config: [harnesses] must define at least one harness");
  }

  return entries.map(([name, raw]) => {
    if (!isPlainObject(raw)) {
      throw new Error(`Invalid config: harnesses.${name} must be a table`);
    }

    const unknownKeys = Object.keys(raw).filter(key => !ALLOWED_HARNESS_KEYS.has(key));
    if (unknownKeys.length > 0) {
      throw new Error(`Invalid config: harnesses.${name} has unknown key(s): ${unknownKeys.join(", ")}`);
    }

    const command = requireNonEmptyString(raw.command, `harnesses.${name}.command`);
    const modelFlag =
      raw.model_flag === undefined
        ? "--model"
        : requireNonEmptyString(raw.model_flag, `harnesses.${name}.model_flag`);

    let promptFlag: string | undefined;
    if (raw.prompt_flag !== undefined) {
      if (typeof raw.prompt_flag !== "string") {
        throw new Error(`Invalid config: harnesses.${name}.prompt_flag must be a string`);
      }
      const trimmed = raw.prompt_flag.trim();
      if (trimmed.length > 0) {
        promptFlag = trimmed;
      }
    }

    const printFlag =
      raw.print_flag === undefined
        ? undefined
        : requireFlag(raw.print_flag, `harnesses.${name}.print_flag`);

    const printPromptFlag =
      raw.print_prompt_flag === undefined
        ? undefined
        : requireNonEmptyString(raw.print_prompt_flag, `harnesses.${name}.print_prompt_flag`);

    if (printFlag !== undefined && printPromptFlag !== undefined) {
      throw new Error(
        `Invalid config: harnesses.${name} cannot set both print_flag and print_prompt_flag`,
      );
    }

    const continueFlag =
      raw.continue_flag === undefined
        ? undefined
        : requireFlag(raw.continue_flag, `harnesses.${name}.continue_flag`);

    const effortFlag =
      raw.effort_flag === undefined
        ? undefined
        : requireNonEmptyString(raw.effort_flag, `harnesses.${name}.effort_flag`);

    const trustSettingsFlag =
      raw.trust_settings_flag === undefined
        ? undefined
        : requireNonEmptyString(raw.trust_settings_flag, `harnesses.${name}.trust_settings_flag`);

    let trustedRoots: string[] | undefined;
    if (raw.trusted_roots !== undefined) {
      if (!Array.isArray(raw.trusted_roots) || raw.trusted_roots.length === 0) {
        throw new Error(`Invalid config: harnesses.${name}.trusted_roots must be a non-empty array`);
      }
      trustedRoots = raw.trusted_roots.map((item, idx) =>
        requireNonEmptyString(item, `harnesses.${name}.trusted_roots[${idx}]`),
      );
    }

    if (trustedRoots !== undefined && trustSettingsFlag === undefined) {
      throw new Error(
        `Invalid config: harnesses.${name}.trusted_roots requires trust_settings_flag`,
      );
    }
    if (trustSettingsFlag !== undefined && trustedRoots === undefined) {
      throw new Error(
        `Invalid config: harnesses.${name}.trust_settings_flag requires trusted_roots`,
      );
    }

    let readOnlyArgs: string[] | undefined;
    if (raw.read_only_args !== undefined) {
      if (!Array.isArray(raw.read_only_args) || raw.read_only_args.length === 0) {
        throw new Error(`Invalid config: harnesses.${name}.read_only_args must be a non-empty array`);
      }
      readOnlyArgs = raw.read_only_args.map((item, idx) =>
        requireNonEmptyString(item, `harnesses.${name}.read_only_args[${idx}]`),
      );
    }

    if (!Array.isArray(raw.models) || raw.models.length === 0) {
      throw new Error(`Invalid config: harnesses.${name}.models must be a non-empty array`);
    }

    const models = raw.models.map((item, idx) =>
      parseModel(item, `harnesses.${name}.models[${idx}]`, effortFlag),
    );

    const harness: HarnessConfig = {
      name,
      command,
      modelFlag,
      promptFlag,
      printFlag,
      printPromptFlag,
      continueFlag,
      effortFlag,
      models,
    };
    if (raw.fast_profile !== undefined) {
      if (effortFlag === undefined) {
        throw new Error(`Invalid config: harnesses.${name}.fast_profile requires effort_flag`);
      }
      harness.fastProfile = requireNonEmptyString(raw.fast_profile, `harnesses.${name}.fast_profile`);
    }
    if (trustSettingsFlag !== undefined && trustedRoots !== undefined) {
      harness.trustSettingsFlag = trustSettingsFlag;
      harness.trustedRoots = trustedRoots;
    }
    if (readOnlyArgs !== undefined) {
      harness.readOnlyArgs = readOnlyArgs;
    }
    return harness;
  });
}

export function parseCliArgs(args: string[]): ParsedArgs {
  let dryRun = false;
  let list = false;
  let interactiveFlag = false;
  let continueSession = false;
  let fast = false;
  let endOfOptions = false;
  let prompt: string | undefined;

  for (const arg of args) {
    if (!endOfOptions) {
      if (arg === "--") {
        endOfOptions = true;
        continue;
      }
      if (arg === "-h" || arg === "--help") {
        return { mode: "help" };
      }
      if (arg === "--list") {
        list = true;
        continue;
      }
      if (arg === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (arg === "-i" || arg === "--interactive") {
        interactiveFlag = true;
        continue;
      }
      if (arg === "-c" || arg === "--continue") {
        continueSession = true;
        continue;
      }
      if (arg === "-f" || arg === "--fast") {
        fast = true;
        continue;
      }
      if (arg.startsWith("-") && arg !== "-") {
        throw new UsageError(`unknown option: ${arg}`);
      }
    }

    if (prompt !== undefined) {
      throw new UsageError("expected at most one prompt argument");
    }
    if (arg.trim().length === 0) {
      throw new UsageError("prompt must not be empty");
    }
    prompt = arg;
  }

  if (list) {
    if (dryRun || interactiveFlag || continueSession || fast || prompt !== undefined) {
      throw new UsageError("--list takes no other options or prompt");
    }
    return { mode: "list" };
  }

  if (interactiveFlag && prompt === undefined) {
    throw new UsageError("-i/--interactive requires a prompt argument");
  }

  return {
    mode: dryRun ? "dry-run" : "launch",
    interactive: prompt === undefined ? true : interactiveFlag,
    continueSession,
    ...(fast && { fast }),
    prompt,
  };
}

export function shouldRecordSession(parsed: ParsedArgs): boolean {
  return parsed.mode === "launch" && parsed.interactive === true;
}

function pickUniform<T>(items: T[], rng: () => number): T {
  const sample = rng();
  const clamped = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1) : 0;
  const index = Math.min(items.length - 1, Math.floor(clamped * items.length));
  return items[index]!;
}

function expandHome(path: string, homeDir: string): string {
  if (path === "~") {
    return homeDir;
  }
  if (path.startsWith("~/")) {
    return join(homeDir, path.slice(2));
  }
  return path;
}

function canonicalizePath(path: string, realpathFn: (p: string) => string): string {
  const resolved = resolve(path);
  try {
    return realpathFn(resolved);
  } catch {
    return resolved;
  }
}

function resolveTrustedCwd(
  harness: HarnessConfig,
  deps: Pick<SelectorDeps, "cwd" | "homeDir" | "realpath">,
): string | undefined {
  if (!harness.trustSettingsFlag || !harness.trustedRoots || !deps.cwd) {
    return undefined;
  }
  const homeDir = deps.homeDir ?? homedir();
  const realpathFn = deps.realpath ?? realpathSync;
  const canonicalCwd = canonicalizePath(deps.cwd, realpathFn);

  for (const root of harness.trustedRoots) {
    const canonicalRoot = canonicalizePath(expandHome(root, homeDir), realpathFn);
    const rel = relative(canonicalRoot, canonicalCwd);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return canonicalCwd;
    }
  }
  return undefined;
}

export function buildArgv(
  harness: HarnessConfig,
  model: ModelConfig,
  options: ArgvOptions,
  deps: Pick<SelectorDeps, "cwd" | "homeDir" | "realpath">,
): string[] {
  const { prompt, oneShot = false, continueSession = false, readOnly = false } = options;
  if (readOnly && harness.readOnlyArgs === undefined) {
    throw new Error(`harness "${harness.name}" does not configure read_only_args`);
  }

  const argv = [harness.command, harness.modelFlag, model.name];
  if (harness.effortFlag !== undefined && model.effort !== undefined) {
    argv.push(harness.effortFlag, model.effort);
  }

  // read_only_args may set the same settings flag, and only one value can win.
  const trustedCwd = readOnly ? undefined : resolveTrustedCwd(harness, deps);
  if (trustedCwd !== undefined && harness.trustSettingsFlag !== undefined) {
    argv.push(
      harness.trustSettingsFlag,
      JSON.stringify({ trustedWorkspaces: [trustedCwd] }),
    );
  }

  // Print comes before continue so subcommands nest: `codex exec resume --last`.
  if (oneShot && harness.printFlag !== undefined) {
    argv.push(...[harness.printFlag].flat());
  }
  // After print, because options like codex's --ephemeral belong to `exec`.
  if (readOnly && harness.readOnlyArgs !== undefined) {
    argv.push(...harness.readOnlyArgs);
  }
  if (continueSession && harness.continueFlag !== undefined) {
    argv.push(...[harness.continueFlag].flat());
  }

  if (prompt !== undefined) {
    if (oneShot) {
      if (harness.printPromptFlag !== undefined) {
        argv.push(harness.printPromptFlag, prompt);
      } else if (harness.printFlag !== undefined) {
        argv.push("--", prompt);
      }
    } else if (harness.promptFlag !== undefined) {
      argv.push(harness.promptFlag, prompt);
    } else {
      argv.push("--", prompt);
    }
  }
  return argv;
}

export function selectAgent(
  harnesses: HarnessConfig[],
  prompt: string | undefined,
  deps: SelectorDeps,
  options?: SelectOptions,
): Selection {
  const isOneShot = prompt !== undefined && !(options?.interactive ?? false);
  const continueSession = options?.continueSession ?? false;

  let harness: HarnessConfig;
  let model: ModelConfig;

  if (continueSession) {
    if (!deps.cwd || !deps.sessionStore) {
      throw new Error("cannot continue session without a working directory and session store");
    }
    const realpathFn = deps.realpath ?? realpathSync;
    const canonicalCwd = canonicalizePath(deps.cwd, realpathFn);
    const record = deps.sessionStore.read(canonicalCwd);
    if (!record) {
      throw new Error(
        `no previous session recorded for ${canonicalCwd} (start a session with a first)`,
      );
    }

    const found = harnesses.find(h => h.name === record.harness);
    if (!found) {
      throw new Error(
        `recorded harness "${record.harness}" for ${canonicalCwd} is no longer configured`,
      );
    }
    if (deps.which(found.command) === null) {
      throw new Error(
        `recorded harness "${found.name}" (${found.command}) is not found on PATH`,
      );
    }
    if (found.continueFlag === undefined) {
      throw new Error(
        `recorded harness "${found.name}" does not configure continue_flag`,
      );
    }
    if (isOneShot && found.printFlag === undefined && found.printPromptFlag === undefined) {
      throw new Error(
        `recorded harness "${found.name}" does not support one-shot prompts`,
      );
    }

    harness = found;
    const matched = harness.models.find(m => m.name === record.model);
    if (matched) {
      model =
        harness.effortFlag !== undefined
          ? { name: matched.name, effort: record.effort ?? matched.effort }
          : { name: matched.name };
    } else {
      model = pickUniform(harness.models, deps.rng);
    }
  } else {
    const installed = harnesses.filter(h => deps.which(h.command) !== null);
    if (installed.length === 0) {
      const names = harnesses.map(h => h.command).join(", ");
      throw new Error(`no configured agent harnesses found on PATH (checked: ${names})`);
    }

    const eligible = isOneShot
      ? installed.filter(h => h.printFlag !== undefined || h.printPromptFlag !== undefined)
      : installed;
    if (eligible.length === 0) {
      const names = installed.map(h => h.name).join(", ");
      throw new Error(
        `no configured agent harnesses on PATH support one-shot prompts (checked: ${names})`,
      );
    }

    const candidates = options?.fast ? eligible.filter(h => h.fastProfile !== undefined) : eligible;
    if (candidates.length === 0) {
      throw new Error("no eligible agent harnesses on PATH support fast mode (configure fast_profile)");
    }
    harness = pickUniform(candidates, deps.rng);
    model = pickUniform(harness.models, deps.rng);
  }

  if (options?.fast && !harness.fastProfile) {
    throw new Error(`recorded harness "${harness.name}" does not support fast mode`);
  }
  // Keep the actual effort in session state so a later -c doesn't opt in to fast mode.
  const launchModel = options?.fast ? { ...model, effort: harness.fastProfile } : model;
  const argv = buildArgv(harness, launchModel, { prompt, oneShot: isOneShot, continueSession }, deps);
  return { harness, model: model.name, effort: model.effort, argv };
}

export function formatModel(model: ModelConfig): string {
  return [model.name, model.effort].filter(Boolean).join(" ");
}

export function formatLaunchNotice(selection: Selection): string {
  const label = formatModel({ name: selection.model, effort: selection.effort });
  return `a: ${selection.harness.name} (${label})`;
}

export function formatList(
  harnesses: HarnessConfig[],
  which: (command: string) => string | null,
): string {
  return harnesses
    .map(harness => {
      const models = harness.models.map(formatModel).join(", ");
      const status = which(harness.command) !== null ? "available" : "missing";
      return `${harness.name}\t${models}\t${harness.command}\t${status}`;
    })
    .join("\n");
}

export function shellQuote(token: string): string {
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(token)) {
    return token;
  }
  return `'${token.replace(/'/g, "'\\''")}'`;
}

export function formatDryRun(selection: Selection): string {
  return [
    `harness: ${selection.harness.name}`,
    `model: ${selection.model}`,
    ...(selection.effort === undefined ? [] : [`effort: ${selection.effort}`]),
    `command: ${selection.argv.map(shellQuote).join(" ")}`,
  ].join("\n");
}

export function resolveConfigPath(
  env: Record<string, string | undefined>,
  homeDir: string,
): string {
  const override = env.AGENT_LAUNCHER_CONFIG?.trim();
  if (override) {
    return override;
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(homeDir, ".config");
  return join(configHome, "agent-launcher", "config.toml");
}

export function resolveStateDir(
  env: Record<string, string | undefined>,
  homeDir: string,
): string {
  const override = env.AGENT_LAUNCHER_STATE_DIR?.trim();
  if (override) {
    return override;
  }
  const stateHome = env.XDG_STATE_HOME?.trim() || join(homeDir, ".local", "state");
  return join(stateHome, "agent-launcher", "sessions");
}

function sessionFilePath(stateDir: string, canonicalCwd: string): string {
  const digest = createHash("sha256").update(canonicalCwd).digest("hex");
  return join(stateDir, `${digest}.json`);
}

export function createFileSessionStore(stateDir: string): SessionStore {
  return {
    read(canonicalCwd: string): SessionRecord | undefined {
      const path = sessionFilePath(stateDir, canonicalCwd);
      let rawText: string;
      try {
        rawText = readFileSync(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          return undefined;
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`could not read session state at ${path}: ${detail}`);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`corrupt session state at ${path}: ${detail}`);
      }

      if (
        !isPlainObject(parsed) ||
        typeof parsed.cwd !== "string" ||
        parsed.cwd.trim().length === 0 ||
        typeof parsed.harness !== "string" ||
        parsed.harness.trim().length === 0 ||
        typeof parsed.model !== "string" ||
        parsed.model.trim().length === 0 ||
        typeof parsed.updatedAt !== "string" ||
        parsed.updatedAt.trim().length === 0 ||
        (parsed.effort !== undefined &&
          (typeof parsed.effort !== "string" || parsed.effort.trim().length === 0))
      ) {
        throw new Error(`corrupt session state at ${path}: invalid record fields`);
      }

      const record: SessionRecord = {
        cwd: parsed.cwd,
        harness: parsed.harness,
        model: parsed.model,
        updatedAt: parsed.updatedAt,
      };
      if (parsed.effort !== undefined) {
        record.effort = parsed.effort;
      }
      return record;
    },

    write(record: SessionRecord): void {
      mkdirSync(stateDir, { recursive: true });
      const target = sessionFilePath(stateDir, record.cwd);
      const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
      renameSync(tmp, target);
    },
  };
}

export function recordSession(
  store: SessionStore,
  record: SessionRecord,
  warn: (message: string) => void = message => process.stderr.write(`${message}\n`),
): void {
  try {
    store.write(record);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn(`a: warning: could not record session state: ${detail}`);
  }
}

export const DEFAULT_QUOTA_REFRESH_AGE_SECONDS = 900;

export interface QuotaTriggerDeps {
  which: (command: string) => string | null;
  spawn: (command: string, args: string[]) => void;
}

export function triggerQuotaCheck(
  harnessName: string,
  deps: QuotaTriggerDeps,
  maxAgeSeconds: number = DEFAULT_QUOTA_REFRESH_AGE_SECONDS,
): boolean {
  const tokensPath = deps.which("tokens");
  if (tokensPath === null) {
    return false;
  }
  try {
    deps.spawn(tokensPath, [
      "--record",
      "--harness",
      harnessName,
      "--if-older-than",
      String(maxAgeSeconds),
    ]);
    return true;
  } catch {
    return false;
  }
}

export function encodeArgv(argv: string[]): string {
  return argv.map(token => `${token}\0`).join("");
}

if (import.meta.main) {
  try {
    const parsed = parseCliArgs(Bun.argv.slice(2));
    if (parsed.mode === "help") {
      process.stdout.write(`${USAGE_TEXT}\n`);
      process.exit(0);
    }

    const configPath = resolveConfigPath(process.env, homedir());
    let tomlSource: string;
    try {
      tomlSource = readFileSync(configPath, "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`could not read config at ${configPath}: ${detail}`);
    }

    const harnesses = parseConfig(tomlSource);
    if (parsed.mode === "list") {
      process.stdout.write(`${formatList(harnesses, command => Bun.which(command))}\n`);
      process.exit(0);
    }

    const cwd = process.cwd();
    const stateDir = resolveStateDir(process.env, homedir());
    const sessionStore = createFileSessionStore(stateDir);
    const selection = selectAgent(
      harnesses,
      parsed.prompt,
      {
        which: command => Bun.which(command),
        rng: Math.random,
        cwd,
        homeDir: homedir(),
        realpath: realpathSync,
        sessionStore,
      },
      parsed,
    );

    if (parsed.mode === "dry-run") {
      process.stdout.write(`${formatDryRun(selection)}\n`);
      process.exit(0);
    }

    if (shouldRecordSession(parsed)) {
      const canonicalCwd = canonicalizePath(cwd, realpathSync);
      const record: SessionRecord = {
        cwd: canonicalCwd,
        harness: selection.harness.name,
        model: selection.model,
        updatedAt: new Date().toISOString(),
      };
      if (selection.effort !== undefined) {
        record.effort = selection.effort;
      }
      recordSession(sessionStore, record);
    }

    triggerQuotaCheck(selection.harness.name, {
      which: command => Bun.which(command),
      spawn: (command, args) => {
        const child = spawn(command, args, { detached: true, stdio: "ignore" });
        child.on("error", () => {});
        child.unref();
      },
    });

    process.stderr.write(`${formatLaunchNotice(selection)}\n`);
    const encoded = encodeArgv(selection.argv);
    const argvFile = process.env.AGENT_LAUNCHER_ARGV_FILE?.trim();
    if (argvFile) {
      writeFileSync(argvFile, encoded, "utf8");
    } else {
      process.stdout.write(encoded);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`a: ${message}\n`);
    process.exit(error instanceof UsageError ? 2 : 1);
  }
}
