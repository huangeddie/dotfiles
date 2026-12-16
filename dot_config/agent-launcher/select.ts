import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface HarnessConfig {
  name: string;
  command: string;
  modelFlag: string;
  promptFlag?: string;
  models: string[];
}

export interface Selection {
  harness: HarnessConfig;
  model: string;
  argv: string[];
}

export interface ParsedArgs {
  mode: "launch" | "dry-run" | "help";
  prompt?: string;
}

export interface SelectorDeps {
  which: (command: string) => string | null;
  rng: () => number;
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
const ALLOWED_HARNESS_KEYS = new Set(["command", "model_flag", "prompt_flag", "models"]);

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

    if (!Array.isArray(raw.models) || raw.models.length === 0) {
      throw new Error(`Invalid config: harnesses.${name}.models must be a non-empty array of strings`);
    }

    const models = raw.models.map((item, idx) =>
      requireNonEmptyString(item, `harnesses.${name}.models[${idx}]`),
    );

    return {
      name,
      command,
      modelFlag,
      promptFlag,
      models,
    };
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
  const argv = [harness.command, harness.modelFlag, model];

  if (prompt !== undefined) {
    if (harness.promptFlag !== undefined) {
      argv.push(harness.promptFlag, prompt);
    } else {
      argv.push("--", prompt);
    }
  }

  return { harness, model, argv };
}

export function formatLaunchNotice(selection: Selection): string {
  return `a: ${selection.harness.name} (${selection.model})`;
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
