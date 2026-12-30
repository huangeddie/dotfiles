import { describe, expect, test } from "bun:test";
import {
  createActivityTracker,
  readActivity,
  type ActivityReading,
  type StatusReport,
} from "../dot_config/tokens/activity";
import type { ProcessResult, ProcessRunner } from "../dot_config/tokens/collectors/types";

interface FakeMachine {
  hostId: string;
  /** Status records by pane. */
  panes: Record<string, object[]>;
  statusFails?: boolean;
}

/** Answers rex commands like a local server; a null peer does not answer. */
function createFakeRex(local: FakeMachine, peers: Record<string, FakeMachine | null>): ProcessRunner {
  const ok = (value: unknown): ProcessResult => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
  const failed: ProcessResult = { exitCode: 1, stdout: "", stderr: "dial timeout" };
  return {
    async run({ argv }) {
      const remote = argv[1] === "-S";
      const machine = remote ? peers[argv[2]!] : local;
      const args = argv.slice(remote ? 3 : 1);
      if (!machine) return failed;
      if (args[0] === "whoami") return ok({ host_id: machine.hostId });
      if (args[0] === "hosts") return ok({ hosts: Object.keys(peers).map(label => ({ host: { label } })) });
      if (args[0] === "ls") return ok({ sessions: [{ session_id: "s1" }] });
      if (args[0] === "block" && args[1] === "ls") {
        return ok({
          blocks: [
            { block_id: "tunnel", creator_name: "com.superlogical.tunnel" },
            ...Object.keys(machine.panes).map(id => ({
              block_id: id,
              creator_name: "com.superlogical.terminal",
            })),
          ],
        });
      }
      if (args[0] === "block" && args[1] === "call" && args.at(-1) === "program_status") {
        const records = machine.panes[args[args.indexOf("-b") + 1]!];
        return machine.statusFails || !records ? failed : ok({ records });
      }
      throw new Error(`unexpected rex command: ${argv.join(" ")}`);
    },
  };
}

const record = (app: string, state: string, updatedAt = "t1") => ({
  state,
  app,
  effective_app: app,
  updated_at: updatedAt,
});

describe("reading activity from Rex", () => {
  test("agents on every machine are read once even when a machine has two labels", async () => {
    const mini: FakeMachine = { hostId: "mini", panes: { p2: [record("antigravity", "idle")] } };
    const reading = await readActivity(
      createFakeRex(
        { hostId: "local", panes: { p1: [record("claude-code", "working"), record("cargo", "working")], p3: [] } },
        { Mini: mini, "Mini LAN": mini, Asleep: null },
      ),
    );
    expect([...reading.keys()].sort()).toEqual(["local", "mini"]);
    expect(reading.get("local")!.map(r => [r.kind, r.state])).toEqual([["claude", "working"]]);
    expect(reading.get("mini")!.map(r => [r.kind, r.state])).toEqual([["agy", "idle"]]);
  });

  test("a peer whose statuses cannot be read is left out rather than reported as having no agents", async () => {
    const reading = await readActivity(
      createFakeRex(
        { hostId: "local", panes: {} },
        { Old: { hostId: "old", panes: { p: [record("codex", "working")] }, statusFails: true } },
      ),
    );
    expect([...reading.keys()]).toEqual(["local"]);
  });

  test("unreadable statuses on this machine reject instead of looking idle", async () => {
    const local: FakeMachine = { hostId: "local", panes: { p: [record("codex", "done")] }, statusFails: true };
    await expect(readActivity(createFakeRex(local, {}))).rejects.toThrow();
  });
});

const MINUTE = 60_000;

function report(state: string, updatedAt: string, source = "pane"): StatusReport {
  return { source, kind: "claude", state, updatedAt };
}

/** Tracks one Claude harness that was fetched at time 0, checking once a minute. */
function trackClaude(first: ActivityReading | null, todayTokens: number | null = 100) {
  const tracker = createActivityTracker();
  let minute = 0;
  const check = (reading: ActivityReading | null, tokens: number | null = todayTokens) => {
    minute++;
    const inactive = tracker.check(
      [{ name: "claude", kind: "claude", todayTokens: tokens }],
      reading,
      minute * MINUTE,
    );
    return { active: !inactive.has("claude"), due: tracker.needsFetch("claude", [], minute * MINUTE) };
  };
  const fetch = (succeeded = true) => {
    tracker.fetchStarted("claude", minute * MINUTE);
    tracker.fetchFinished("claude", succeeded);
  };
  fetch();
  const initial = check(first);
  return { tracker, check, fetch, initial, now: () => minute * MINUTE };
}

const on = (...reports: StatusReport[]): ActivityReading => new Map([["local", reports]]);
const IDLE = { active: false, due: false };
const ACTIVE = { active: true, due: true };

describe("deciding what to fetch", () => {
  test("sessions that stay done, idle, or blocked are inactive and not fetched", () => {
    for (const state of ["done", "idle", "blocked"]) {
      const { check, initial } = trackClaude(on(report(state, "t1")));
      expect(initial).toEqual(IDLE);
      expect(check(on(report(state, "t1")))).toEqual(IDLE);
    }
  });

  test("a working session is active even when its report time is unchanged", () => {
    const { check, fetch } = trackClaude(on(report("working", "t1")));
    fetch();
    expect(check(on(report("working", "t1")))).toEqual(ACTIVE);
  });

  test("a done session that worked and finished again between checks is fetched once", () => {
    const { check, fetch } = trackClaude(on(report("done", "t1")));
    expect(check(on(report("done", "t2")))).toEqual(ACTIVE);
    // The dot settles, but the usage is still waiting for the quota timer.
    expect(check(on(report("done", "t2")))).toEqual({ active: false, due: true });
    fetch();
    expect(check(on(report("done", "t2")))).toEqual(IDLE);
  });

  test("a session that opens or closes between checks is fetched", () => {
    const { check, fetch } = trackClaude(on());
    expect(check(on(report("idle", "t1")))).toEqual(ACTIVE);
    fetch();
    expect(check(on())).toEqual(ACTIVE);
  });

  test("another machine's activity counts, and losing contact with it does not", () => {
    const both = (updatedAt: string): ActivityReading =>
      new Map([["local", []], ["mini", [report("done", updatedAt)]]]);
    const { check, fetch } = trackClaude(both("t1"));
    expect(check(on())).toEqual(IDLE);
    expect(check(both("t1"))).toEqual(IDLE);
    expect(check(on())).toEqual(IDLE);
    expect(check(both("t2"))).toEqual(ACTIVE);
    fetch();
    expect(check(both("t2"))).toEqual(IDLE);
  });

  test("local token growth outside a pane counts, but the midnight reset does not", () => {
    const { check, fetch } = trackClaude(on(), 100);
    expect(check(on(), 150)).toEqual(ACTIVE);
    fetch();
    expect(check(on(), 0)).toEqual(IDLE);
    expect(check(on(), null)).toEqual(IDLE);
    expect(check(on(), 5)).toEqual(ACTIVE);
  });

  test("everything is fetched while Rex cannot be read", () => {
    const { check, fetch, initial } = trackClaude(null);
    expect(initial).toEqual(ACTIVE);
    fetch();
    expect(check(null)).toEqual(ACTIVE);
    fetch();
    expect(check(on(report("done", "t1")))).toEqual(IDLE);
  });

  test("a failed fetch is retried while the harness is inactive", () => {
    const { check, fetch } = trackClaude(on());
    fetch(false);
    expect(check(on())).toEqual({ active: false, due: true });
    fetch();
    expect(check(on())).toEqual(IDLE);
  });

  test("activity seen while a fetch is in flight is still pending after it succeeds", () => {
    const { tracker, check, now } = trackClaude(on(report("done", "t1")));
    tracker.fetchStarted("claude", now());
    check(on(report("done", "t2")));
    tracker.fetchFinished("claude", true);
    expect(tracker.needsFetch("claude", [], now())).toBe(true);
  });

  test("an inactive harness is fetched once after a quota window resets", () => {
    const { tracker, fetch, check, now } = trackClaude(on());
    const buckets = [{ resetAt: new Date(now() + 30_000).toISOString() }, { resetAt: null }];
    expect(tracker.needsFetch("claude", buckets, now())).toBe(false);
    check(on());
    expect(tracker.needsFetch("claude", buckets, now())).toBe(true);
    fetch();
    expect(tracker.needsFetch("claude", buckets, now())).toBe(false);
  });
});
