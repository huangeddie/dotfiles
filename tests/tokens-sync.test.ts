import { describe, expect, test } from "bun:test";
import type { ProcessRequest, ProcessResult, ProcessRunner } from "../dot_config/tokens/collectors/types";
import {
  createSqliteHistoryStore,
  type BackfillWindowRecord,
  type HistoryStore,
} from "../dot_config/tokens/history";
import { decodeHistory, encodeHistory, syncHistory } from "../dot_config/tokens/sync";

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const RESET_MS = Date.parse("2026-12-26T05:00:00Z");

function makeWindow(
  reading: { bin?: number; usedPercent?: number; sampledAtMs?: number } = {},
  overrides: Partial<BackfillWindowRecord> = {},
): BackfillWindowRecord {
  const { bin = 10, usedPercent = 60, sampledAtMs = RESET_MS - FIVE_HOURS_MS * 0.49 } = reading;
  return {
    harness: "codex",
    bucketId: "codex:primary",
    windowKind: "5h",
    durationMs: FIVE_HOURS_MS,
    resetAtMs: RESET_MS,
    bins: new Map([[bin, { usedPercent, sampledAtMs }]]),
    ...overrides,
  };
}

const ok = (value: unknown): ProcessResult => ({
  exitCode: 0,
  stdout: typeof value === "string" ? value : JSON.stringify(value),
  stderr: "",
});

interface FakePeer {
  /** null means the machine does not answer. */
  hostId: string | null;
  exitCode?: number;
  screen?: string;
  killFails?: boolean;
}

/** Answers rex commands like a local server that knows the given peers. */
function createFakeRex(peers: Record<string, FakePeer>): { runner: ProcessRunner; calls: string[] } {
  const calls: string[] = [];
  const answer = (argv: readonly string[]): ProcessResult => {
    const remote = argv[1] === "-S";
    const label = remote ? argv[2]! : null;
    const command = remote ? argv[3] : argv[1];
    if (label === null) {
      if (command === "whoami") return ok({ host_id: "local-id" });
      if (command === "hosts") return ok({ hosts: Object.keys(peers).map(l => ({ host: { label: l } })) });
      throw new Error(`unexpected local command: ${argv.join(" ")}`);
    }
    const peer = peers[label]!;
    if (peer.hostId === null) return { exitCode: 1, stdout: "", stderr: "dial timeout" };
    if (command === "whoami") return ok({ host_id: peer.hostId });
    if (command === "new") {
      return ok({ session_id: `session-${label}`, initial_windows: [{ block_ids: [`block-${label}`] }] });
    }
    if (command === "wait") {
      const exitCode = peer.exitCode ?? 0;
      // Rex returns the child's own status as well as printing it.
      return { ...ok({ exit_code: exitCode }), exitCode };
    }
    if (command === "capture") return ok(peer.screen ?? "");
    if (command === "kill") return { ...ok(""), exitCode: peer.killFails ? 1 : 0 };
    throw new Error(`unexpected remote command: ${argv.join(" ")}`);
  };
  return {
    calls,
    runner: {
      async run(request: ProcessRequest) {
        calls.push(request.argv.join(" "));
        return answer(request.argv);
      },
    },
  };
}

async function withStore(run: (store: HistoryStore) => Promise<void>): Promise<void> {
  const store = createSqliteHistoryStore(":memory:");
  try {
    await run(store);
  } finally {
    store.close();
  }
}

describe("tokens sync", () => {
  test("decodeHistory_reads_payload_with_surrounding_output_and_wrapped_lines", () => {
    const records = [makeWindow(), makeWindow({ bin: 19, sampledAtMs: RESET_MS }, { harness: "claude" })];
    const wrapped = encodeHistory(records).replace(/(.{80})/g, "$1\r\n");
    expect(decodeHistory(`Last login: today\n${wrapped}\n\n`)).toEqual(records);
  });

  test("decodeHistory_rejects_truncated_missing_and_unsupported_payloads", () => {
    const payload = encodeHistory([makeWindow()]);
    expect(() => decodeHistory(payload.slice(0, -4))).toThrow();
    expect(() => decodeHistory("")).toThrow();
    expect(() => decodeHistory(payload.replace("TOKENS-HISTORY:1:", "TOKENS-HISTORY:2:"))).toThrow("version");
  });

  test("decodeHistory_rejects_out_of_range_values", () => {
    const invalid = [
      makeWindow({ bin: 20 }),
      makeWindow({ usedPercent: 101 }),
      makeWindow({ sampledAtMs: RESET_MS - 1.5 }),
      makeWindow({}, { durationMs: 0 }),
      makeWindow({ sampledAtMs: RESET_MS + 5 * 60_000 + 60_001 }),
      makeWindow({ sampledAtMs: RESET_MS - FIVE_HOURS_MS - 5 * 60_000 - 60_001 }),
    ];
    for (const record of invalid) {
      expect(() => decodeHistory(encodeHistory([makeWindow(), record]))).toThrow();
    }
  });

  test("syncHistory_merges_reachable_peers_when_another_is_unreachable", async () => {
    const { runner } = createFakeRex({
      "Mac Mini": { hostId: null },
      "MacBook Pro": { hostId: "mbp-id", screen: encodeHistory([makeWindow()]) },
    });
    await withStore(async store => {
      expect(await syncHistory({ runner, store })).toEqual([
        { label: "Mac Mini", windows: 0, error: "unreachable" },
        { label: "MacBook Pro", windows: 1, error: null },
      ]);
      expect(store.exportWindows()).toEqual([makeWindow()]);
    });
  });

  test("syncHistory_exports_each_machine_once_and_skips_itself", async () => {
    const screen = encodeHistory([makeWindow()]);
    const { runner, calls } = createFakeRex({
      "Mini PC": { hostId: "minipc-id", screen },
      "minipc.example": { hostId: "minipc-id", screen },
      Desktop: { hostId: "local-id", screen },
    });
    await withStore(async store => {
      const results = await syncHistory({ runner, store });
      expect(results.map(result => result.label)).toEqual(["Mini PC"]);
    });
    expect(calls.filter(call => call.includes("--export"))).toEqual([
      expect.stringContaining("rex -S Mini PC new "),
    ]);
  });

  for (const [name, peer, error] of [
    ["export_fails", { hostId: "mini-id", exitCode: 1, screen: "unknown option" }, "export failed (exit 1)"],
    [
      "output_is_invalid",
      { hostId: "mini-id", screen: encodeHistory([makeWindow()]).slice(0, -4) },
      "invalid history: missing or incomplete",
    ],
  ] as const) {
    test(`syncHistory_closes_remote_session_and_writes_nothing_when_${name}`, async () => {
      const { runner, calls } = createFakeRex({ "Mac Mini": peer });
      await withStore(async store => {
        const [result] = await syncHistory({ runner, store });
        expect(result?.error).toBe(error);
        expect(store.exportWindows()).toEqual([]);
      });
      expect(calls).toContain("rex -S Mac Mini kill session-Mac Mini");
    });
  }

  test("syncHistory_reports_a_session_left_behind_even_when_the_export_also_failed", async () => {
    const { runner } = createFakeRex({
      "Mac Mini": { hostId: "mini-id", exitCode: 1, killFails: true },
      "Mini PC": { hostId: "minipc-id", screen: encodeHistory([makeWindow()]), killFails: true },
    });
    await withStore(async store => {
      expect(await syncHistory({ runner, store })).toEqual([
        { label: "Mac Mini", windows: 0, error: "export failed (exit 1); session cleanup failed" },
        { label: "Mini PC", windows: 1, error: "session cleanup failed" },
      ]);
    });
  });

  test("syncHistory_returns_empty_without_hosts", async () => {
    const { runner, calls } = createFakeRex({});
    await withStore(async store => {
      expect(await syncHistory({ runner, store })).toEqual([]);
    });
    expect(calls.some(call => call.includes(" new "))).toBe(false);
  });
});
