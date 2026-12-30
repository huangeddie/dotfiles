import { collectorKindOf, type CollectorKind } from "./collectors/registry";
import type { ProcessRunner } from "./collectors/types";
import type { QuotaBucket } from "./model";
import { identifyMachines, readRexJson, requireText } from "./rex";

const REQUEST_TIMEOUT_MS = 5_000;
const TERMINAL_CREATOR = "com.superlogical.terminal";

/** The latest status an agent reported to Rex. */
export interface StatusReport {
  /** Identifies the pane and the record within it. */
  source: string;
  kind: CollectorKind;
  state: string;
  updatedAt: string;
}

/** Reports by host ID. A machine that could not be read has no entry. */
export type ActivityReading = Map<string, StatusReport[]>;

async function readMachine(runner: ProcessRunner, target: readonly string[]): Promise<StatusReport[]> {
  const read = (...args: string[]) => readRexJson(runner, REQUEST_TIMEOUT_MS, ...target, ...args);

  const { sessions } = await read("ls", "--json");
  const reports = await Promise.all(
    (sessions ?? []).map(async ({ session_id: session }: { session_id: string }) => {
      const { blocks } = await read("block", "ls", "-s", session, "--json");
      const panes: string[] = (blocks ?? [])
        .filter((block: { creator_name: string }) => block.creator_name === TERMINAL_CREATOR)
        .map((block: { block_id: string }) => block.block_id);
      return Promise.all(
        panes.map(async pane => {
          const { records } = await read("block", "call", "-s", session, "-b", pane, "program_status");
          return (records ?? []).map(
            (record: Record<string, unknown>): StatusReport => ({
              source: `${pane}/${record.id ?? ""}`,
              kind: collectorKindOf(String(record.effective_app ?? "")),
              state: requireText(record.state, "state"),
              updatedAt: requireText(record.updated_at, "report time"),
            }),
          );
        }),
      );
    }),
  );
  return (reports.flat(2) as StatusReport[]).filter(report => report.kind !== "unsupported");
}

/** Reads agent statuses from every machine. Throws if this machine's Rex server cannot be read. */
export async function readActivity(runner: ProcessRunner): Promise<ActivityReading> {
  const { hostId, peers } = await identifyMachines(runner, REQUEST_TIMEOUT_MS);
  const reading: ActivityReading = new Map();
  await Promise.all([
    readMachine(runner, []).then(reports => reading.set(hostId, reports)),
    ...peers.map(async peer => {
      if (peer.hostId === null) return;
      try {
        reading.set(peer.hostId, await readMachine(runner, ["-S", peer.label]));
      } catch {
        // Leave it out, so that losing contact does not look like its sessions closing.
      }
    }),
  ]);
  return reading;
}

export interface HarnessUsage {
  name: string;
  kind: CollectorKind;
  /** Tokens used today on this machine, or null if not counted yet. */
  todayTokens: number | null;
}

export interface ActivityTracker {
  /** Returns the names of inactive harnesses. A null reading means Rex could not be read, so none are. */
  check(harnesses: readonly HarnessUsage[], reading: ActivityReading | null, nowMs: number): Set<string>;
  fetchStarted(name: string, nowMs: number): void;
  fetchFinished(name: string, succeeded: boolean): void;
  /** Whether quota may have changed since the last successful fetch began. */
  needsFetch(name: string, buckets: readonly Pick<QuotaBucket, "resetAt">[], nowMs: number): boolean;
}

/** Changes whenever a report of this kind is added, removed, or repeated with a new time. */
function fingerprint(reports: readonly StatusReport[], kind: CollectorKind): string {
  return reports
    .filter(report => report.kind === kind)
    .map(report => `${report.source}@${report.updatedAt}`)
    .sort()
    .join("\n");
}

export function createActivityTracker(): ActivityTracker {
  let lastReports: ActivityReading | null = null;
  const lastTokens = new Map<string, number>();
  const lastActiveAt = new Map<string, number>();
  const startedAt = new Map<string, number>();
  /** When the last fetch began, only if it succeeded. */
  const fetchedAt = new Map<string, number>();

  const isActiveInRex = (kind: CollectorKind, reading: ActivityReading): boolean =>
    [...reading].some(
      ([hostId, reports]) =>
        reports.some(report => report.kind === kind && report.state === "working") ||
        (lastReports !== null &&
          fingerprint(reports, kind) !== fingerprint(lastReports.get(hostId) ?? [], kind)),
    );

  return {
    check(harnesses, reading, nowMs) {
      const inactive = new Set<string>();
      for (const { name, kind, todayTokens } of harnesses) {
        const tokensGrew = todayTokens !== null && todayTokens > (lastTokens.get(name) ?? Infinity);
        if (todayTokens !== null) {
          lastTokens.set(name, todayTokens);
        }
        if (reading === null || tokensGrew || isActiveInRex(kind, reading)) {
          lastActiveAt.set(name, nowMs);
        } else {
          inactive.add(name);
        }
      }
      if (reading !== null) {
        lastReports = new Map([...(lastReports ?? []), ...reading]);
      }
      return inactive;
    },

    fetchStarted(name, nowMs) {
      startedAt.set(name, nowMs);
      fetchedAt.delete(name);
    },

    fetchFinished(name, succeeded) {
      const started = startedAt.get(name);
      if (succeeded && started !== undefined) {
        fetchedAt.set(name, started);
      }
    },

    needsFetch(name, buckets, nowMs) {
      const fetched = fetchedAt.get(name);
      if (fetched === undefined || (lastActiveAt.get(name) ?? 0) > fetched) {
        return true;
      }
      return buckets.some(({ resetAt }) => {
        const resetMs = resetAt === null ? NaN : Date.parse(resetAt);
        return resetMs > fetched && resetMs <= nowMs;
      });
    },
  };
}
