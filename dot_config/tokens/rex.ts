import type { ProcessResult, ProcessRunner } from "./collectors/types";

export interface RexPeer {
  label: string;
  /** null means the machine did not answer. */
  hostId: string | null;
  error: string | null;
}

export function requireText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`bad ${name}`);
  }
  return value;
}

export function requireSuccess(result: ProcessResult): string {
  if (result.timedOut) throw new Error("timed out");
  if (result.exitCode !== 0) throw new Error("unreachable");
  return result.stdout;
}

export async function readRexJson(runner: ProcessRunner, timeoutMs: number, ...args: string[]) {
  return JSON.parse(requireSuccess(await runner.run({ argv: ["rex", ...args], timeoutMs })));
}

/** Finds this machine and every other one, plus an entry for each label that did not answer. */
export async function identifyMachines(
  runner: ProcessRunner,
  timeoutMs: number,
): Promise<{ hostId: string; peers: RexPeer[] }> {
  const [self, listing] = await Promise.all([
    readRexJson(runner, timeoutMs, "whoami", "--json"),
    readRexJson(runner, timeoutMs, "hosts", "--json"),
  ]).catch(cause => {
    throw new Error(`local Rex server: ${(cause as Error).message}`);
  });
  const labels: string[] = listing.hosts.map((entry: { host: { label: string } }) => entry.host.label);

  const identified = await Promise.all(
    labels.map(async (label): Promise<RexPeer> => {
      try {
        const peer = await readRexJson(runner, timeoutMs, "-S", label, "whoami", "--json");
        return { label, hostId: requireText(peer.host_id, "host ID"), error: null };
      } catch (cause) {
        return { label, hostId: null, error: (cause as Error).message };
      }
    }),
  );

  // Labels name host entries, not machines, so keep the first label for each machine.
  const hostId = requireText(self.host_id, "host ID");
  const seen = new Set<string>([hostId]);
  const peers = identified.filter(peer => {
    if (peer.hostId === null) return true;
    if (seen.has(peer.hostId)) return false;
    seen.add(peer.hostId);
    return true;
  });
  return { hostId, peers };
}
