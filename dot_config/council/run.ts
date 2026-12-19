import { join } from "node:path";

export type PromptDelivery =
  | { kind: "stdin" }
  | { kind: "arg" }
  | { kind: "flag"; flag: string };

export interface ProviderConfig {
  name: string;
  label: string;
  command: string;
  args: string[];
  prompt: PromptDelivery;
}

export interface ParsedArgs {
  mode: "run" | "dry-run" | "list" | "help";
  providers?: string[];
  timeoutSeconds: number;
  prompt?: string;
  promptFile?: string;
}

export interface ProviderInvocation {
  provider: ProviderConfig;
  argv: string[];
  stdin?: string;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export const DEFAULT_TIMEOUT_SECONDS = 600;

const ALLOWED_ROOT_KEYS = new Set(["providers"]);
const ALLOWED_PROVIDER_KEYS = new Set([
  "label",
  "command",
  "args",
  "prompt_mode",
  "prompt_flag",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid config: ${label} must be a non-empty string`);
  }
  return value.trim();
}

export function parseConfig(tomlSource: string): ProviderConfig[] {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(tomlSource);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid TOML config: ${detail}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error("Invalid config: missing [providers] table");
  }

  const unknownRootKeys = Object.keys(parsed).filter(key => !ALLOWED_ROOT_KEYS.has(key));
  if (unknownRootKeys.length > 0) {
    throw new Error(`Invalid config: unknown top-level key(s): ${unknownRootKeys.join(", ")}`);
  }

  if (!isPlainObject(parsed.providers)) {
    throw new Error("Invalid config: missing [providers] table");
  }

  const entries = Object.entries(parsed.providers);
  if (entries.length === 0) {
    throw new Error("Invalid config: [providers] must define at least one provider");
  }

  return entries.map(([name, raw]) => {
    if (!isPlainObject(raw)) {
      throw new Error(`Invalid config: providers.${name} must be a table`);
    }

    const unknownKeys = Object.keys(raw).filter(key => !ALLOWED_PROVIDER_KEYS.has(key));
    if (unknownKeys.length > 0) {
      throw new Error(`Invalid config: providers.${name} has unknown key(s): ${unknownKeys.join(", ")}`);
    }

    const label = requireNonEmptyString(raw.label, `providers.${name}.label`);
    const command = requireNonEmptyString(raw.command, `providers.${name}.command`);

    if (!Array.isArray(raw.args)) {
      throw new Error(`Invalid config: providers.${name}.args must be an array of strings`);
    }
    const args = raw.args.map((item, idx) =>
      requireNonEmptyString(item, `providers.${name}.args[${idx}]`),
    );

    if (raw.prompt_flag !== undefined && raw.prompt_mode !== undefined) {
      throw new Error(`Invalid config: providers.${name} cannot set both prompt_flag and prompt_mode`);
    }

    let prompt: PromptDelivery;
    if (raw.prompt_flag !== undefined) {
      prompt = {
        kind: "flag",
        flag: requireNonEmptyString(raw.prompt_flag, `providers.${name}.prompt_flag`),
      };
    } else if (raw.prompt_mode === undefined || raw.prompt_mode === "stdin") {
      prompt = { kind: "stdin" };
    } else if (raw.prompt_mode === "arg") {
      prompt = { kind: "arg" };
    } else {
      throw new Error(
        `Invalid config: providers.${name}.prompt_mode must be "stdin" or "arg"`,
      );
    }

    return { name, label, command, args, prompt };
  });
}

function requireOptionValue(args: string[], index: number, option: string): string {
  const value = args[index + 1];
  if (value === undefined) {
    throw new UsageError(`${option} requires a value`);
  }
  return value;
}

export function parseCliArgs(args: string[]): ParsedArgs {
  let dryRun = false;
  let list = false;
  let providers: string[] | undefined;
  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  let prompt: string | undefined;
  let promptFile: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      return { mode: "help", timeoutSeconds: DEFAULT_TIMEOUT_SECONDS };
    }
    if (arg === "--list") {
      list = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--providers") {
      const raw = requireOptionValue(args, i, "--providers");
      i += 1;
      const seen = new Set<string>();
      const parsed: string[] = [];
      for (const part of raw.split(",")) {
        const trimmed = part.trim();
        if (trimmed.length === 0) {
          throw new UsageError("--providers must be a comma-separated list of non-empty provider names");
        }
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          parsed.push(trimmed);
        }
      }
      providers = parsed;
      continue;
    }
    if (arg === "--timeout") {
      const raw = requireOptionValue(args, i, "--timeout");
      i += 1;
      const trimmed = raw.trim();
      const parsed = Number(trimmed);
      if (trimmed.length === 0 || !Number.isFinite(parsed) || parsed < 0) {
        throw new UsageError(`--timeout must be a non-negative number of seconds (got: ${raw})`);
      }
      timeoutSeconds = parsed;
      continue;
    }
    if (arg === "--prompt") {
      const raw = requireOptionValue(args, i, "--prompt");
      i += 1;
      if (raw.trim().length === 0) {
        throw new UsageError("--prompt must not be empty");
      }
      prompt = raw;
      continue;
    }
    if (arg === "--prompt-file") {
      const raw = requireOptionValue(args, i, "--prompt-file");
      i += 1;
      if (raw.trim().length === 0) {
        throw new UsageError("--prompt-file must not be empty");
      }
      promptFile = raw;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new UsageError(`unknown option: ${arg}`);
    }
    throw new UsageError(`unexpected positional argument: ${arg}`);
  }

  if (prompt !== undefined && promptFile !== undefined) {
    throw new UsageError("cannot specify both --prompt and --prompt-file");
  }

  const result: ParsedArgs = {
    mode: list ? "list" : dryRun ? "dry-run" : "run",
    timeoutSeconds,
  };
  if (providers !== undefined) {
    result.providers = providers;
  }
  if (prompt !== undefined) {
    result.prompt = prompt;
  }
  if (promptFile !== undefined) {
    result.promptFile = promptFile;
  }
  return result;
}

export function resolveConfigPath(
  env: Record<string, string | undefined>,
  homeDir: string,
): string {
  const override = env.COUNCIL_CONFIG?.trim();
  if (override) {
    return override;
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(homeDir, ".config");
  return join(configHome, "council", "config.toml");
}

export function resolveProviders(
  configured: ProviderConfig[],
  requested: string[] | undefined,
  which: (command: string) => string | null,
): ProviderConfig[] {
  if (requested !== undefined) {
    const byName = new Map(configured.map(provider => [provider.name, provider]));
    const requestedSet = new Set<string>();
    for (const name of requested) {
      const provider = byName.get(name);
      if (provider === undefined) {
        const known = configured.map(item => item.name).join(", ");
        throw new Error(`unknown provider "${name}" (configured: ${known})`);
      }
      if (which(provider.command) === null) {
        throw new Error(
          `requested provider "${provider.name}" (${provider.command}) was not found on PATH`,
        );
      }
      requestedSet.add(name);
    }
    return configured.filter(provider => requestedSet.has(provider.name));
  }

  const eligible = configured.filter(provider => which(provider.command) !== null);
  if (eligible.length === 0) {
    const commands = configured.map(provider => provider.command).join(", ");
    throw new Error(`no configured council providers found on PATH (checked: ${commands})`);
  }
  return eligible;
}

export function buildInvocation(
  provider: ProviderConfig,
  prompt: string,
): ProviderInvocation {
  const baseArgv = [provider.command, ...provider.args];
  if (provider.prompt.kind === "stdin") {
    return { provider, argv: baseArgv, stdin: prompt };
  }
  if (provider.prompt.kind === "arg") {
    return { provider, argv: [...baseArgv, "--", prompt] };
  }
  return { provider, argv: [...baseArgv, provider.prompt.flag, prompt] };
}

function shellQuote(token: string): string {
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(token)) {
    return token;
  }
  return `'${token.replace(/'/g, "'\\''")}'`;
}

export function formatList(
  configured: ProviderConfig[],
  which: (command: string) => string | null,
): string {
  return configured
    .map(provider => {
      const status = which(provider.command) !== null ? "available" : "missing";
      return `${provider.name}\t${provider.label}\t${provider.command}\t${status}`;
    })
    .join("\n");
}

function formatDelivery(delivery: PromptDelivery): string {
  if (delivery.kind === "flag") {
    return `flag (${delivery.flag})`;
  }
  return delivery.kind;
}

export function formatDryRun(invocations: ProviderInvocation[]): string {
  return invocations
    .map(invocation =>
      [
        `${invocation.provider.label} (${invocation.provider.name})`,
        `  prompt: ${formatDelivery(invocation.provider.prompt)}`,
        `  command: ${invocation.argv.map(shellQuote).join(" ")}`,
      ].join("\n"),
    )
    .join("\n\n");
}
