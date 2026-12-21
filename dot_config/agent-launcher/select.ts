import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export interface ModelConfig {
  name: string;
  effort?: string;
}

export interface HarnessConfig {
  name: string;
  command: string;
  modelFlag: string;
  promptFlag?: string;
  effortFlag?: string;
  trustSettingsFlag?: string;
  trustedRoots?: string[];
  models: ModelConfig[];
}

export interface Selection {
  harness: HarnessConfig;
  model: string;
  effort?: string;
  argv: string[];
}

export interface ParsedArgs {
  mode: "launch" | "dry-run" | "help";
  prompt?: string;
}

export interface SelectorDeps {
  which: (command: string) => string | null;
  rng: () => number;
  cwd?: string;
  homeDir?: string;
  realpath?: (path: string) => string;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

const USAGE_TEXT = [
  "Usage: a [--dry-run] [--] [prompt]",
  "",
  "Launch a random installed AI coding harness and model from TOML config.",
  "",
  "Options:",
  "  --dry-run   Print the selected harness, model, and command without launching",
  "  -h, --help  Show this help message",
  "",
  "Environment:",
  "  AGENT_LAUNCHER_CONFIG  Override config path (default: $XDG_CONFIG_HOME/agent-launcher/config.toml)",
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

const ALLOWED_ROOT_KEYS = new Set(["harnesses"]);
const ALLOWED_HARNESS_KEYS = new Set([
  "command",
  "model_flag",
  "prompt_flag",
  "effort_flag",
  "trust_settings_flag",
  "trusted_roots",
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
      effortFlag,
      models,
    };
    if (trustSettingsFlag !== undefined && trustedRoots !== undefined) {
      harness.trustSettingsFlag = trustSettingsFlag;
      harness.trustedRoots = trustedRoots;
    }
    return harness;
  });
}

export function parseCliArgs(args: string[]): ParsedArgs {
  let dryRun = false;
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
      if (arg === "--dry-run") {
        dryRun = true;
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

  return {
    mode: dryRun ? "dry-run" : "launch",
    prompt,
  };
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
  deps: SelectorDeps,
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

export function selectAgent(
  harnesses: HarnessConfig[],
  prompt: string | undefined,
  deps: SelectorDeps,
): Selection {
  const eligible = harnesses.filter(harness => deps.which(harness.command) !== null);
  if (eligible.length === 0) {
    const names = harnesses.map(h => h.command).join(", ");
    throw new Error(`no configured agent harnesses found on PATH (checked: ${names})`);
  }

  const harness = pickUniform(eligible, deps.rng);
  const model = pickUniform(harness.models, deps.rng);
  const argv = [harness.command, harness.modelFlag, model.name];
  if (harness.effortFlag !== undefined && model.effort !== undefined) {
    argv.push(harness.effortFlag, model.effort);
  }

  const trustedCwd = resolveTrustedCwd(harness, deps);
  if (trustedCwd !== undefined && harness.trustSettingsFlag !== undefined) {
    argv.push(
      harness.trustSettingsFlag,
      JSON.stringify({ trustedWorkspaces: [trustedCwd] }),
    );
  }

  if (prompt !== undefined) {
    if (harness.promptFlag !== undefined) {
      argv.push(harness.promptFlag, prompt);
    } else {
      argv.push("--", prompt);
    }
  }

  return { harness, model: model.name, effort: model.effort, argv };
}

export function formatLaunchNotice(selection: Selection): string {
  const label = [selection.model, selection.effort].filter(Boolean).join(" ");
  return `a: ${selection.harness.name} (${label})`;
}

function shellQuote(token: string): string {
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
    const selection = selectAgent(harnesses, parsed.prompt, {
      which: command => Bun.which(command),
      rng: Math.random,
      cwd: process.cwd(),
      homeDir: homedir(),
      realpath: realpathSync,
    });

    if (parsed.mode === "dry-run") {
      process.stdout.write(`${formatDryRun(selection)}\n`);
      process.exit(0);
    }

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
