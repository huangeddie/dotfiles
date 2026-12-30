import type { ProcessResult, ProcessRunner } from "./collectors/types";
import { clusterToleranceMs, type BackfillWindowRecord, type HistoryStore } from "./history";

const PAYLOAD_VERSION = 1;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;
const SESSION_LABEL = "tokens-sync";
const EXPORT_WAIT_SECONDS = 120;
const REQUEST_TIMEOUT_MS = 15_000;
const CAPTURE_TIMEOUT_MS = 30_000;

// Rex jobs skip interactive shell config, which is what adds these to PATH.
const EXPORT_SCRIPT =
  'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:$PATH"; exec tokens --export';

export interface PeerSyncResult {
  label: string;
  windows: number;
  error: string | null;
}

interface WireWindow extends Omit<BackfillWindowRecord, "bins"> {
  bins: [bin: number, usedPercent: number, sampledAtMs: number][];
}

export function encodeHistory(records: readonly BackfillWindowRecord[]): string {
  const windows = records.map(
    (record): WireWindow => ({
      ...record,
      bins: [...record.bins].map(([bin, sample]) => [bin, sample.usedPercent, sample.sampledAtMs]),
    }),
  );
  const compressed = Bun.gzipSync(Buffer.from(JSON.stringify(windows)));
  return `TOKENS-HISTORY:${PAYLOAD_VERSION}:${Buffer.from(compressed).toString("base64")}:END`;
}

function requireInteger(value: unknown, min: number, max: number, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new Error(`bad ${name}`);
  }
  return value as number;
}

function requireText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`bad ${name}`);
  }
  return value;
}

function parseWindow(raw: Partial<Record<keyof WireWindow, unknown>> | null): BackfillWindowRecord {
  const durationMs = requireInteger(raw?.durationMs, 1, Number.MAX_SAFE_INTEGER, "duration");
  const resetAtMs = requireInteger(raw?.resetAtMs, 1, Number.MAX_SAFE_INTEGER, "reset time");
  if (!Array.isArray(raw?.bins)) {
    throw new Error("bad readings");
  }
  const slackMs = clusterToleranceMs(durationMs) + CLOCK_SKEW_TOLERANCE_MS;
  const bins = new Map(
    raw.bins.map((reading: unknown) => {
      if (!Array.isArray(reading)) {
        throw new Error("bad readings");
      }
      return [
        requireInteger(reading[0], 0, 19, "progress bin"),
        {
          usedPercent: requireInteger(reading[1], 0, 100, "percentage"),
          sampledAtMs: requireInteger(
            reading[2],
            resetAtMs - durationMs - slackMs,
            resetAtMs + slackMs,
            "reading time",
          ),
        },
      ] as const;
    }),
  );
  return {
    harness: requireText(raw.harness, "harness"),
    bucketId: requireText(raw.bucketId, "bucket"),
    windowKind: requireText(raw.windowKind, "window kind"),
    durationMs,
    resetAtMs,
    bins,
  };
}

/** Reads a payload out of captured terminal text, which may be wrapped. Throws unless all of it is valid. */
export function decodeHistory(text: string): BackfillWindowRecord[] {
  const match = /TOKENS-HISTORY:(\d+):([A-Za-z0-9+/=]+):END/.exec(text.replace(/\s+/g, ""));
  if (!match) {
    throw new Error("missing or incomplete");
  }
  if (Number(match[1]) !== PAYLOAD_VERSION) {
    throw new Error(`unsupported version ${match[1]}`);
  }
  let windows: unknown;
  try {
    windows = JSON.parse(Buffer.from(Bun.gunzipSync(Buffer.from(match[2]!, "base64"))).toString("utf8"));
  } catch {
    throw new Error("corrupt data");
  }
  if (!Array.isArray(windows)) {
    throw new Error("corrupt data");
  }
  return windows.map(parseWindow);
}

function requireSuccess(result: ProcessResult): string {
  if (result.timedOut) throw new Error("timed out");
  if (result.exitCode !== 0) throw new Error("unreachable");
  return result.stdout;
}

async function pullPeer(runner: ProcessRunner, store: HistoryStore, label: string): Promise<PeerSyncResult> {
  const remote = (timeoutMs: number, ...args: string[]) =>
    runner.run({ argv: ["rex", "-S", label, ...args], timeoutMs });

  let session: string | null = null;
  let windows = 0;
  let error: string | null = null;
  try {
    const created = JSON.parse(
      requireSuccess(
        await remote(
          REQUEST_TIMEOUT_MS,
          "new", SESSION_LABEL, "--keep-open", "--json", "--", "sh", "-c", EXPORT_SCRIPT,
        ),
      ),
    );
    session = requireText(created.session_id, "session");
    const block = requireText(created.initial_windows?.[0]?.block_ids?.[0], "block");

    // Rex returns the child's status, so only stdout tells a failed export from a failed wait.
    const waited = await remote(
      (EXPORT_WAIT_SECONDS + 15) * 1_000,
      "wait", "-s", session, "--json", block, "--for", `${EXPORT_WAIT_SECONDS}s`,
    );
    if (waited.timedOut || waited.stdout.trim() === "") throw new Error("timed out");
    const exitCode: unknown = JSON.parse(waited.stdout).exit_code;
    if (exitCode !== 0) throw new Error(`export failed (exit ${exitCode})`);

    const screen = requireSuccess(
      await remote(CAPTURE_TIMEOUT_MS, "capture", "-s", session, "-b", block, "--trim", "--unwrap"),
    );
    let records: BackfillWindowRecord[];
    try {
      records = decodeHistory(screen);
    } catch (cause) {
      throw new Error(`invalid history: ${(cause as Error).message}`);
    }
    windows = store.importWindows(records);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (session !== null) {
      const closed = await remote(REQUEST_TIMEOUT_MS, "kill", session).catch(() => null);
      if (closed?.exitCode !== 0) {
        error = [error, "session cleanup failed"].filter(Boolean).join("; ");
      }
    }
  }
  return { label, windows, error };
}

/** Merges every other Rex machine's history into the store. Returns [] when there are none. */
export async function syncHistory(deps: {
  runner: ProcessRunner;
  store: HistoryStore;
}): Promise<PeerSyncResult[]> {
  const { runner, store } = deps;
  const readJson = async (...args: string[]) =>
    JSON.parse(requireSuccess(await runner.run({ argv: ["rex", ...args], timeoutMs: REQUEST_TIMEOUT_MS })));

  const [self, listing] = await Promise.all([
    readJson("whoami", "--json"),
    readJson("hosts", "--json"),
  ]).catch(cause => {
    throw new Error(`local Rex server: ${(cause as Error).message}`);
  });
  const labels: string[] = listing.hosts.map((entry: { host: { label: string } }) => entry.host.label);

  const identified = await Promise.all(
    labels.map(async label => {
      try {
        const peer = await readJson("-S", label, "whoami", "--json");
        return { label, hostId: requireText(peer.host_id, "host ID"), error: null };
      } catch (cause) {
        return { label, hostId: null, error: (cause as Error).message };
      }
    }),
  );

  // Labels name host entries, not machines, so keep the first label for each machine.
  const seen = new Set<string>([requireText(self.host_id, "host ID")]);
  const pulls: Promise<PeerSyncResult>[] = [];
  for (const { label, hostId, error } of identified) {
    if (hostId === null) {
      pulls.push(Promise.resolve({ label, windows: 0, error }));
    } else if (!seen.has(hostId)) {
      seen.add(hostId);
      pulls.push(pullPeer(runner, store, label));
    }
  }
  return Promise.all(pulls);
}
