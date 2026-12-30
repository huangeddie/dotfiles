import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CliRenderer, CliRendererErrorEvent, CliRendererHandlerErrorEvent } from "@opentui/core";
import { parseConfig, resolveConfigPath, type HarnessConfig } from "../agent-launcher/select";
import { createActivityTracker, readActivity, type ActivityReading } from "./activity";
import {
  parseClaudeCredentialsJson,
  type ClaudeCredential,
  type ClaudeCredentialStore,
} from "./collectors/claude";
import { createRefreshCoordinator, resolveCollectorKind, type CollectorContext } from "./collectors/registry";
import {
  createBunProcessRunner,
  createFetchHttpClient,
  type DayBounds,
  type FileEntry,
  type FileSystem,
  type ProcessRunner,
} from "./collectors/types";
import {
  backfillCodexSessions,
  computePaceComparison,
  computeWindowProgress,
  createSqliteHistoryStore,
  isTrackableHarness,
  resolveHistoryDbPath,
  runRecordBatch,
  type BucketPace,
  type HistoryStore,
} from "./history";
import {
  ACTIVITY_CHECK_SECONDS,
  DEFAULT_INTERVAL_SECONDS,
  LOCAL_REFRESH_SECONDS,
  createInitialState,
  formatHistoryWarning,
  parseArgs,
  resolveHistoryWarning,
  sanitizeTerminalText,
  type HarnessSnapshot,
  type HistoryWarningState,
} from "./model";
import { encodeHistory, syncHistory } from "./sync";

/** Exit status of --sync when no other machine is configured. */
const NO_PEERS_EXIT_CODE = 3;

const HELP = `Usage: tokens [--interval SECONDS] [--record [--harness NAME] [--if-older-than SECONDS] | --backfill | --sync | --export] [--help]

Live terminal dashboard for quota capacity and local token usage across the
harnesses configured for \`a\` (~/.config/agent-launcher/config.toml).

Options:
  --interval SECONDS       Seconds between quota polls of harnesses in use (default: ${DEFAULT_INTERVAL_SECONDS})
  --record                 Poll once without opening the TUI and record live quota history
  --harness NAME           With --record, poll only the named harness from config.toml
  --if-older-than SECONDS  With --record, skip harnesses checked within SECONDS or rate-limited
  --backfill               Import historical Codex quota snapshots from local session logs
  --sync                   Merge quota history from your other Rex machines into this one
  --export                 Print this machine's quota history for another machine's --sync
  -h, --help               Show help without opening the terminal UI

Keys:
  ↑/↓ or j/k          Select harness
  Enter / Space       Toggle harness details
  r                   Refresh all harnesses now
  PgUp / PgDn         Scroll on short terminals
  q / Ctrl+C          Quit

Environment:
  AGENT_LAUNCHER_CONFIG  Override agent-launcher config.toml path
  TOKENS_HISTORY_DB      Override SQLite history path (default: $XDG_STATE_HOME/tokens/history.sqlite)
  CLAUDE_CONFIG_DIR      Override ~/.claude directory
  CODEX_HOME             Override ~/.codex directory
  AGY_DATA_DIR           Override ~/.gemini/antigravity-cli directory`;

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

function openHistoryStoreSafe(dbPath: string): { store: HistoryStore | null; warning: string | null } {
  try {
    return { store: createSqliteHistoryStore(dbPath), warning: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { store: null, warning: sanitizeTerminalText(detail, 160) || "could not open history database" };
  }
}

function computeLinearPaces(snapshot: HarnessSnapshot, nowMs: number): Record<string, BucketPace> {
  const paces: Record<string, BucketPace> = {};
  for (const bucket of snapshot.buckets) {
    const pace = computePaceComparison(bucket, nowMs, []);
    if (pace !== null) {
      paces[bucket.id] = pace;
    }
  }
  return paces;
}

function computeSnapshotPaces(
  snapshot: HarnessSnapshot,
  store: HistoryStore | null,
  nowMs: number,
): { paces: Record<string, BucketPace>; warning: string | null } {
  if (snapshot.buckets.length === 0) {
    return { paces: {}, warning: null };
  }
  if (!store) {
    return { paces: computeLinearPaces(snapshot, nowMs), warning: null };
  }
  try {
    return { paces: store.computePaces(snapshot.name, snapshot.buckets, nowMs), warning: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      paces: computeLinearPaces(snapshot, nowMs),
      warning: sanitizeTerminalText(detail, 160) || "history query failed",
    };
  }
}

async function runRecordOnce(
  harnesses: readonly HarnessConfig[],
  ctx: CollectorContext,
  dbPath: string,
  options: { harness: string | null; ifOlderThanSeconds: number | null },
): Promise<void> {
  let targetHarnesses = harnesses;
  if (options.harness !== null) {
    const matched = harnesses.find(h => h.name === options.harness);
    if (!matched) {
      throw new Error(`unknown harness: ${options.harness}`);
    }
    targetHarnesses = [matched];
  }
  const store = createSqliteHistoryStore(dbPath);
  try {
    const result = await runRecordBatch(targetHarnesses, ctx, store, {
      ifOlderThanSeconds: options.ifOlderThanSeconds,
    });
    for (const line of result.lines) {
      console.log(line);
    }
    for (const err of result.writeErrors) {
      console.error(`tokens: history write error (${err})`);
    }
    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  } finally {
    store.close();
  }
}

async function runSyncOnce(store: HistoryStore): Promise<void> {
  if (Bun.which("rex") === null) {
    throw new Error("--sync needs rex on PATH");
  }
  // Ctrl+C also reaches the rex children. Unwind instead of exiting so that remote sessions get closed.
  process.on("SIGINT", () => {
    process.exitCode = 130;
  });
  const results = await syncHistory({ runner: createBunProcessRunner(new Set()), store });
  if (results.length === 0) {
    console.error("no other Rex hosts");
    process.exitCode ??= NO_PEERS_EXIT_CODE;
  }
  for (const { label, windows, error } of results) {
    const name = sanitizeTerminalText(label, 32);
    if (error === null) {
      console.log(`${name}: ${windows} windows`);
    } else {
      console.error(`${name}: ${sanitizeTerminalText(error, 80)}`);
      process.exitCode ??= 1;
    }
  }
}

/**
 * Runs --sync in its own process so the UI stays responsive, and so quitting
 * the dashboard does not interrupt closing the sessions it opened on peers.
 */
function startBackgroundSync(onDone: (warning: string | null) => void): void {
  const child = spawn(process.execPath, ["--no-install", Bun.main, "--sync"], {
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (text: string) => {
    errors += text;
  });
  child.on("error", error => onDone(error.message));
  child.on("close", code => {
    const succeeded = code === 0 || code === NO_PEERS_EXIT_CODE;
    onDone(succeeded ? null : errors.trim().split("\n").join(" · ") || "sync failed");
  });
  // The pipe holds the event loop open separately from the process itself.
  child.unref();
  (child.stderr as Socket).unref();
}

async function main(): Promise<void> {
  const options = parseArgs(Bun.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }

  const home = homedir();
  const configPath = resolveConfigPath(process.env, home);
  const historyDbPath = resolveHistoryDbPath(process.env, home);
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
  const codexHome = process.env.CODEX_HOME?.trim() || join(home, ".codex");
  const agyDataDir = process.env.AGY_DATA_DIR?.trim() || join(home, ".gemini", "antigravity-cli");

  const fs = createRealFileSystem();

  if (options.backfill || options.sync || options.exportHistory) {
    const store = createSqliteHistoryStore(historyDbPath);
    try {
      const summary = await backfillCodexSessions({
        fs,
        codexHome,
        store,
        nowMs: Date.now(),
      });
      if (options.exportHistory) {
        console.log(encodeHistory(store.exportWindows()));
      } else if (options.sync) {
        await runSyncOnce(store);
      } else {
        console.log(
          `codex backfill: ${summary.scannedFiles} files · ${summary.windowsRecorded} windows · ${summary.samplesRecorded} bin samples`,
        );
      }
    } finally {
      store.close();
    }
    return;
  }

  let currentHarnesses = readHarnessesFromConfig(configPath);

  const activeChildren = new Set<Bun.Subprocess>();
  const shutdownController = new AbortController();
  const runner = createBunProcessRunner(activeChildren);
  const http = createFetchHttpClient(shutdownController.signal);
  const claudeCredentials = createClaudeCredentialStore(claudeConfigDir, fs, runner);

  const ctx: CollectorContext = {
    runner,
    http,
    claudeCredentials,
    fs,
    which: cmd => Bun.which(cmd),
    claudeConfigDir,
    codexHome,
    agyDataDir,
    now: () => Date.now(),
    dayBounds: localDayBounds,
  };

  if (options.record) {
    const abortChildren = () => {
      shutdownController.abort();
      for (const child of activeChildren) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already-exited subprocesses.
        }
      }
    };
    const onSigint = () => {
      process.exitCode = 130;
      abortChildren();
    };
    const onSigterm = () => {
      process.exitCode = 143;
      abortChildren();
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    try {
      await runRecordOnce(currentHarnesses, ctx, historyDbPath, {
        harness: options.harness,
        ifOlderThanSeconds: options.ifOlderThanSeconds,
      });
    } finally {
      abortChildren();
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    }
    return;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("tokens needs an interactive terminal on both stdin and stdout; run it from a TTY.");
  }

  const coordinator = createRefreshCoordinator(ctx);
  const activity = createActivityTracker();
  const openedHistory = openHistoryStoreSafe(historyDbPath);
  const historyStore = openedHistory.store;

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
    shutdownController.abort();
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

    let historyWarnState: HistoryWarningState = {
      writeError: openedHistory.warning,
      readError: null,
    };

    const initialState = createInitialState(
      currentHarnesses,
      findAvailableHarnesses(currentHarnesses),
      Date.now(),
    );
    initialState.historyWarning = formatHistoryWarning(historyWarnState);

    let refreshQuotas!: (onlyIfNeeded: boolean) => void;
    const controller = mountDashboard(renderer, initialState, {
      onRefresh: () => refreshQuotas(false),
      onQuit: () => finish(),
    });
    cleanupUi = controller.cleanup;

    const updateHistoryWarn = (update: {
      wrote?: boolean;
      writeError?: string | null;
      read?: boolean;
      readError?: string | null;
    }) => {
      historyWarnState = resolveHistoryWarning(historyWarnState, update);
      const formatted = formatHistoryWarning(historyWarnState);
      if (formatted !== controller.getState().historyWarning) {
        controller.dispatch({ type: "historyWarning", message: formatted });
      }
    };

    refreshQuotas = onlyIfNeeded => {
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

      const nowMs = Date.now();
      const due = new Set(
        controller
          .getState()
          .harnesses.filter(({ name, buckets }) => !onlyIfNeeded || activity.needsFetch(name, buckets, nowMs))
          .map(({ name }) => name),
      );
      const recordCheckSafe = (
        harnessName: string,
        checkedAtMs: number,
        retryAtMs?: number | null,
      ): string | null => {
        if (historyStore === null) return null;
        try {
          historyStore.recordCheck(harnessName, checkedAtMs, retryAtMs);
          return null;
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          return sanitizeTerminalText(detail, 160) || "history write failed";
        }
      };

      void coordinator.refreshAll(
        currentHarnesses.filter(({ name }) => due.has(name)),
        snapshot => {
          if (finished) return;
          activity.fetchFinished(snapshot.name, snapshot.status === "live");
          const nowMs = Date.now();
          const shouldRecordCheck =
            historyStore !== null &&
            snapshot.status !== "missing" &&
            snapshot.status !== "unsupported";
          const shouldWriteSnapshot =
            historyStore !== null &&
            snapshot.status === "live" &&
            snapshot.source === "live" &&
            snapshot.buckets.length > 0;
          let writeError: string | null = null;
          if (shouldRecordCheck) {
            writeError = recordCheckSafe(snapshot.name, nowMs, snapshot.retryAtMs ?? null);
          }
          if (shouldWriteSnapshot) {
            try {
              historyStore.recordLiveSnapshot(snapshot, nowMs);
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              writeError ??= sanitizeTerminalText(detail, 160) || "history write failed";
            }
          }
          const shouldWrite = shouldRecordCheck || shouldWriteSnapshot;
          const shouldRead = historyStore !== null && snapshot.buckets.length > 0;
          const { paces, warning: readError } = computeSnapshotPaces(snapshot, historyStore, nowMs);
          if (shouldWrite || shouldRead) {
            updateHistoryWarn({
              wrote: shouldWrite,
              writeError,
              read: shouldRead,
              readError,
            });
          }
          controller.dispatch({
            type: "refreshResult",
            snapshot: { ...snapshot, paces },
          });
        },
        harnessName => {
          if (!finished) {
            const nowMs = Date.now();
            activity.fetchStarted(harnessName, nowMs);
            const harness = currentHarnesses.find(h => h.name === harnessName);
            if (historyStore !== null && harness && isTrackableHarness(harness, cmd => Bun.which(cmd))) {
              const writeError = recordCheckSafe(harnessName, nowMs);
              if (writeError !== null) {
                updateHistoryWarn({ wrote: true, writeError });
              }
            }
            controller.dispatch({ type: "refreshStart", harnessName, nowMs });
          }
        },
      );
    };

    const refreshPaces = (force: boolean) => {
      const nowMs = Date.now();
      for (const harness of controller.getState().harnesses) {
        if (harness.buckets.length === 0) continue;
        const currentPaces = harness.paces ?? {};
        const needsUpdate = force || harness.buckets.some(bucket => {
          const progress = computeWindowProgress(bucket, nowMs);
          const prevPace = currentPaces[bucket.id];
          if (progress === null) return prevPace !== undefined;
          return (
            prevPace === undefined ||
            prevPace.progressBin !== progress.progressBin ||
            prevPace.elapsedPercent !== progress.elapsedPercent
          );
        });
        if (needsUpdate) {
          const { paces, warning: readError } = computeSnapshotPaces(harness, historyStore, nowMs);
          if (historyStore !== null) {
            updateHistoryWarn({ read: true, readError });
          }
          controller.dispatch({ type: "pacesUpdate", harnessName: harness.name, paces });
        }
      }
    };

    const triggerLocalRefresh = () => {
      if (finished) return;
      refreshPaces(false);
      void coordinator.refreshLocal(currentHarnesses, (harnessName, localTokens) => {
        if (!finished) {
          controller.dispatch({ type: "localTokensResult", harnessName, localTokens, nowMs: Date.now() });
        }
      });
    };

    const checkActivity = async () => {
      let reading: ActivityReading | null = null;
      try {
        reading = await readActivity(runner);
      } catch {
        // Without Rex, treat every harness as active and keep polling it.
      }
      if (finished) return;
      const localTokens = new Map(controller.getState().harnesses.map(h => [h.name, h.localTokens]));
      const inactive = activity.check(
        currentHarnesses.map(harness => ({
          name: harness.name,
          kind: resolveCollectorKind(harness),
          todayTokens: localTokens.get(harness.name)?.today.totalTokens ?? null,
        })),
        reading,
        Date.now(),
      );
      controller.dispatch({ type: "activityUpdate", inactive });
    };
    let runningCheck: Promise<void> | null = null;
    const updateActivity = () =>
      (runningCheck ??= checkActivity().finally(() => {
        runningCheck = null;
      }));

    refreshQuotas(false);
    void updateActivity();
    if (Bun.which("rex") !== null) {
      startBackgroundSync(warning => {
        if (finished) return;
        controller.dispatch({ type: "syncWarning", message: warning });
        refreshPaces(true);
      });
    }
    intervals.push(
      setInterval(() => void updateActivity().then(() => refreshQuotas(true)), options.intervalSeconds * 1_000),
    );
    intervals.push(setInterval(() => void updateActivity(), ACTIVITY_CHECK_SECONDS * 1_000));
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
      historyStore?.close();
    } catch {
      // Ignore close failures during shutdown.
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
