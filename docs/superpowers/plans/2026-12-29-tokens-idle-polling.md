# tokens Idle-Aware Polling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fetch a harness's quota on the timer only when it may have been used, and show inactive harnesses with a hollow dot.

**Architecture:** `rex.ts` holds the machine lookup now private to `sync.ts`. `activity.ts` reads status reports through it (effect) and decides what is active and what needs a fetch (pure, in `createActivityTracker`). `main.ts` wires both to timers; `model.ts` and `ui.ts` carry the indicator.

**Tech Stack:** Bun (`>=1.4.0`), TypeScript (strict), `bun:test`, Rex CLI.

**Spec:** [2026-12-29-tokens-idle-polling-design.md](../specs/2026-12-29-tokens-idle-polling-design.md)

## Global Constraints

- No new dependencies. Unit tests use a fake `ProcessRunner` and explicit times.
- Activity checks run every 60 seconds and never open Rex sessions.
- Compare report times only with earlier ones from the same pane.
- `--record`, `--sync`, and the five-second local counts behave as before.

## Review Focus

- **A fetch fails while its harness is inactive:** the next tick retries it instead of leaving it stale (Task 2).
- **A sleeping machine wakes with unchanged sessions:** no activity is reported (Task 2).
- **Local token counts drop at midnight:** no activity, and later growth still counts (Task 2).
- **Work happens while a fetch is in flight:** the next tick fetches again (Task 2).
- **A quota refresh replaces the snapshot:** the hollow dot does not flicker back to green (Task 3).

---

### Task 1: Read status reports from every machine

**Files:** Create `dot_config/tokens/rex.ts`, `dot_config/tokens/activity.ts`, `tests/tokens-activity.test.ts`. Modify `dot_config/tokens/sync.ts`, `dot_config/tokens/collectors/registry.ts`.

**Interfaces (produces):**
- `rex.ts`: `readRexJson(runner, timeoutMs, ...args)`, `requireSuccess(result)`, `requireText(value, name)`, `identifyMachines(runner, timeoutMs): Promise<{ hostId: string; peers: { label: string; hostId: string | null; error: string | null }[] }>`, deduplicated and without this machine.
- `registry.ts`: `collectorKindOf(name: string): CollectorKind`, used by `resolveCollectorKind`.
- `activity.ts`: `type ActivityReading = Map<hostId, StatusReport[]>`, `StatusReport { source: string; kind: CollectorKind; state: string; updatedAt: string }`, `readActivity(runner): Promise<ActivityReading>`.

- [ ] Tests: reports from local and peer panes are returned once per machine; an unreachable peer is absent and the rest remain; a local failure rejects.
- [ ] Implement; existing `tokens-sync` tests stay green.
- [ ] Commit.

### Task 2: Decide what is active and what needs a fetch

**Files:** Modify `dot_config/tokens/activity.ts`, `tests/tokens-activity.test.ts`.

**Interfaces (produces):** `createActivityTracker(): ActivityTracker` with
- `check(harnesses: { name; kind; todayTokens: number | null }[], reading: ActivityReading | null, nowMs): Set<string>`, returning inactive names; `null` means Rex could not be read, so none are inactive.
- `fetchStarted(name, nowMs)`, `fetchFinished(name, succeeded)`.
- `needsFetch(name, buckets, nowMs): boolean`.

- [ ] Tests: working; done with an unchanged time; done with a newer time; session gone; blocked; token growth; Rex unreadable; window reset; and each Review Focus line for this task.
- [ ] Implement: a harness needs a fetch if it has no successful fetch since the last attempt, was active at or after that fetch began, or has a `resetAt` between then and now.
- [ ] Commit.

### Task 3: Wire the timers and the indicator

**Files:** Modify `model.ts`, `ui.ts`, `main.ts`, `tests/tokens-model.test.ts`, `docs/qa/tokens.md`.

**Interfaces:** `HarnessSnapshot.inactive?: boolean`; action `{ type: "activityUpdate"; inactive: ReadonlySet<string> }`; `ACTIVITY_CHECK_SECONDS = 60`.

- [ ] Tests: live and inactive renders `○`; a stale, inactive harness renders `◐`; `inactive` survives `refreshResult`.
- [ ] Implement. The quota timer awaits an activity check, then fetches only what `needsFetch` selects. Opening and `r` fetch everything.
- [ ] Add QA checks, run them against the real dashboard, and commit.
