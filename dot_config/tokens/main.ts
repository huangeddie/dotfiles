import { readFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CliRenderer, CliRendererErrorEvent, CliRendererHandlerErrorEvent } from "@opentui/core";
import { parseConfig, resolveConfigPath, type HarnessConfig } from "../agent-launcher/select";
import {
  parseClaudeCredentialsJson,
  type ClaudeCredential,
  type ClaudeCredentialStore,
} from "./collectors/claude";
import { createRefreshCoordinator, type CollectorContext } from "./collectors/registry";
import type { DayBounds, FileEntry, FileSystem, HttpClient, ProcessRequest, ProcessResult, ProcessRunner } from "./collectors/types";
import {
  DEFAULT_INTERVAL_SECONDS,
  LOCAL_REFRESH_SECONDS,
  createInitialState,
  parseArgs,
  sanitizeTerminalText,
} from "./model";

const HELP = `Usage: tokens [--interval SECONDS] [--help]

Live terminal dashboard for quota capacity and local token usage across the
harnesses configured for \`a\` (~/.config/agent-launcher/config.toml).

Options:
  --interval SECONDS  Remote quota poll interval in seconds (default: ${DEFAULT_INTERVAL_SECONDS})
  -h, --help          Show help without opening the terminal UI

Keys:
  ↑/↓ or j/k          Select harness
  Enter / Space       Toggle harness details
  r                   Refresh all harnesses now
  PgUp / PgDn         Scroll on short terminals
  q / Ctrl+C          Quit

Environment:
  AGENT_LAUNCHER_CONFIG  Override agent-launcher config.toml path
  CLAUDE_CONFIG_DIR      Override ~/.claude directory
  CODEX_HOME             Override ~/.codex directory`;

function localDayBounds(nowMs: number): DayBounds {
  const start = new Date(nowMs);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { startMs: start.getTime(), endMs: end.getTime() };
}

function createRealFileSystem(): FileSystem {
  return {
    async readText(path: string): Promise<string | null> {
      try {
        return await readFile(path, "utf8");
      } catch {
        return null;
      }
    },

    async listFiles(dir: string, suffix: string): Promise<FileEntry[]> {
      const results: FileEntry[] = [];
      const walk = async (current: string): Promise<void> => {
        let entries;
        try {
          entries = await readdir(current, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = join(current, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.isFile() && entry.name.endsWith(suffix)) {
            try {
              const st = await stat(full);
              results.push({ path: full, mtimeMs: st.mtimeMs });
            } catch {
              continue;
            }
          }
        }
      };
      await walk(dir);
      return results;
    },
  };
}

function createRealProcessRunner(activeChildren: Set<Bun.Subprocess>): ProcessRunner {
  return {
    async run(request: ProcessRequest): Promise<ProcessResult> {
      const child = Bun.spawn([...request.argv], {
        stdin: request.stdin !== undefined ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      activeChildren.add(child);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may have already exited.
        }
      }, request.timeoutMs);

      try {
        if (request.stdin !== undefined && child.stdin) {
          child.stdin.write(request.stdin);
          child.stdin.end();
        }
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { exitCode, stdout, stderr, timedOut };
      } finally {
        clearTimeout(timer);
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        await child.exited.catch(() => {});
        activeChildren.delete(child);
      }
    },
  };
}

function createRealHttpClient(): HttpClient {
  return {
    async get(url: string, headers: Record<string, string>, timeoutMs: number) {
      const response = await fetch(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await response.text();
      return { status: response.status, ok: response.ok, body };
    },
  };
}

function createClaudeCredentialStore(
  claudeConfigDir: string,
  fs: FileSystem,
  runner: ProcessRunner,
): ClaudeCredentialStore {
  return {
    async read(): Promise<ClaudeCredential | null> {
      const credPath = join(claudeConfigDir, ".credentials.json");
      const raw = await fs.readText(credPath);
      if (raw !== null) {
        const parsed = parseClaudeCredentialsJson(raw);
        if (parsed) return parsed;
      }
      if (process.platform === "darwin") {
        const result = await runner.run({
          argv: ["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"],
          timeoutMs: 3_000,
        });
        if (!result.timedOut && result.exitCode === 0 && result.stdout.trim().length > 0) {
          return parseClaudeCredentialsJson(result.stdout.trim());
        }
      }
      return null;
    },
  };
}

function readHarnessesFromConfig(configPath: string): HarnessConfig[] {
  const tomlSource = readFileSync(configPath, "utf8");
  return parseConfig(tomlSource);
}

function findAvailableHarnesses(harnesses: readonly HarnessConfig[]): Set<string> {
  const available = new Set<string>();
  for (const harness of harnesses) {
    if (Bun.which(harness.command) !== null) {
      available.add(harness.name);
    }
  }
  return available;
}

async function main(): Promise<void> {
  const options = parseArgs(Bun.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("tokens needs an interactive terminal on both stdin and stdout; run it from a TTY.");
  }

  const home = homedir();
  const configPath = resolveConfigPath(process.env, home);
  let currentHarnesses = readHarnessesFromConfig(configPath);
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
  const codexHome = process.env.CODEX_HOME?.trim() || join(home, ".codex");

  const activeChildren = new Set<Bun.Subprocess>();
  const runner = createRealProcessRunner(activeChildren);
  const fs = createRealFileSystem();
  const http = createRealHttpClient();
  const claudeCredentials = createClaudeCredentialStore(claudeConfigDir, fs, runner);

  const ctx: CollectorContext = {
    runner,
    http,
    claudeCredentials,
    fs,
    which: cmd => Bun.which(cmd),
    claudeConfigDir,
    codexHome,
    now: () => Date.now(),
    dayBounds: localDayBounds,
  };
  const coordinator = createRefreshCoordinator(ctx);

  let renderer: CliRenderer | undefined;
  let cleanupUi: (() => void) | undefined;
  let finished = false;
  let failure: unknown;
  let complete!: () => void;
  const completion = new Promise<void>(resolve => {
    complete = resolve;
  });

  const intervals: Array<ReturnType<typeof setInterval>> = [];
  const finish = (error?: unknown) => {
    if (finished) return;
    finished = true;
    failure = error;
    for (const timer of intervals) {
      clearInterval(timer);
    }
    intervals.length = 0;
    for (const child of activeChildren) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already-exited subprocesses.
      }
    }
    complete();
  };

  const interrupt = () => {
    process.exitCode = 130;
    finish();
  };
  const terminate = () => {
    process.exitCode = 143;
    finish();
  };
  const onFailure = (error: unknown) => finish(error);
  const onRenderError = (event: CliRendererErrorEvent | CliRendererHandlerErrorEvent) => finish(event.error);
  const onDestroy = () => finish();

  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.on("uncaughtException", onFailure);
  process.on("unhandledRejection", onFailure);

  try {
    const [{ createCliRenderer }, { mountDashboard }] = await Promise.all([
      import("@opentui/core"),
      import("./ui"),
    ]);
    if (finished) return;

    renderer = await createCliRenderer({
      exitOnCtrlC: false,
      exitSignals: [],
      consoleMode: "disabled",
    });
    if (finished) return;

    renderer.on("render:error", onRenderError);
    renderer.on("handler:error", onRenderError);
    renderer.on("destroy", onDestroy);

    const initialState = createInitialState(
      currentHarnesses,
      findAvailableHarnesses(currentHarnesses),
      Date.now(),
    );

    let triggerRemoteRefresh!: () => void;
    const controller = mountDashboard(renderer, initialState, {
      onRefresh: () => triggerRemoteRefresh(),
      onQuit: () => finish(),
    });
    cleanupUi = controller.cleanup;

    triggerRemoteRefresh = () => {
      if (finished) return;
      try {
        const reloaded = readHarnessesFromConfig(configPath);
        currentHarnesses = reloaded;
        controller.dispatch({
          type: "configReload",
          harnesses: reloaded,
          available: findAvailableHarnesses(reloaded),
          nowMs: Date.now(),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        controller.dispatch({ type: "configWarning", message: detail });
      }

      void coordinator.refreshAll(
        currentHarnesses,
        snapshot => {
          if (!finished) {
            controller.dispatch({ type: "refreshResult", snapshot });
          }
        },
        harnessName => {
          if (!finished) {
            controller.dispatch({ type: "refreshStart", harnessName, nowMs: Date.now() });
          }
        },
      );
    };

    const triggerLocalRefresh = () => {
      if (finished) return;
      void coordinator.refreshLocal(currentHarnesses, (harnessName, localTokens) => {
        if (!finished) {
          controller.dispatch({ type: "localTokensResult", harnessName, localTokens, nowMs: Date.now() });
        }
      });
    };

    triggerRemoteRefresh();
    intervals.push(setInterval(triggerRemoteRefresh, options.intervalSeconds * 1_000));
    intervals.push(setInterval(triggerLocalRefresh, LOCAL_REFRESH_SECONDS * 1_000));
    intervals.push(
      setInterval(() => {
        if (!finished) {
          controller.dispatch({ type: "tick", nowMs: Date.now() });
        }
      }, 1_000),
    );

    await completion;
  } catch (error) {
    if (!finished) finish(error);
  } finally {
    for (const timer of intervals) {
      clearInterval(timer);
    }
    try {
      cleanupUi?.();
    } catch (error) {
      failure ??= error;
    }
    try {
      renderer?.off("render:error", onRenderError);
      renderer?.off("handler:error", onRenderError);
      renderer?.off("destroy", onDestroy);
      renderer?.destroy();
    } catch (error) {
      failure ??= error;
    }
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("uncaughtException", onFailure);
    process.off("unhandledRejection", onFailure);
  }

  if (failure !== undefined) {
    throw failure;
  }
}

try {
  await main();
} catch (error) {
  const message = sanitizeTerminalText(error instanceof Error ? error.message : String(error), 240);
  console.error(`tokens failed: ${message}`);
  process.exitCode = 1;
}
