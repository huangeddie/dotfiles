# tokens: skip quota polling for inactive harnesses

## Intent and why

The dashboard fetches every harness's quota every five minutes, even when
nothing is using it. Those requests are wasted and count toward rate limits.
Rex already knows which agents are working, so use that to decide what to fetch,
and show it.

## Goals, non-goals, and anti-goals

- **Goals:**
  - Fetch a harness on the timer only when it may have been used since its last
    fetch, on any machine.
  - Notice an agent that went done → working → done between two checks.
  - Show which harnesses are inactive.
- **Non-goals:**
  - Catching a session on another machine that starts and exits between two
    checks. Accepted for now; its usage appears at the next fetch, because quota
    is account-wide. Future work.
  - Detecting runs outside a pane, such as council, on other machines.
  - Changing `--record`, `--sync`, or the five-second local token counts.
- **Anti-goals:**
  - Showing old quota as current because activity detection failed.
  - Opening sessions on other machines, or delaying input, to check activity.

## Constraints

- Quota belongs to the account, so activity on every Rex machine counts.
- Rex keeps the latest status report per pane (`program_status`), with the app,
  state, and time. Claude, Codex, and agy all report. Checked on 2026-12-29:
  Claude's record is removed on exit; agy's remains as `idle`; a finished Codex
  session kept the same time for over ten minutes.
- Host-list entries are not machines. Deduplicate by `whoami` host ID.
- No new dependencies. Decision logic is tested with a fake process runner and
  clock, never real hosts.

## Approaches

1. **Compare status times between checks (chosen).** The time changes on every
   report, so a completed cycle is visible afterwards. Needs only short reads.
2. **Follow the Rex event stream on every machine.** Sees each transition, but
   needs a constant connection per machine, with reconnects after sleep.
3. **Check whether a harness is open in a pane.** Simplest, but a session left
   at its prompt would keep polling forever.

## Design

- **Activity check:** Every minute, and when the dashboard opens, read the status
  reports from all machines. This makes no quota requests. A harness is
  **active** if, on any machine:
  - a pane reports it as `working`;
  - a pane's report time differs from the last one seen for that pane, or a
    report for that harness appeared or disappeared; or
  - its token count on this machine grew since the previous check.

  Otherwise it is **inactive**, including when `done`, `idle`, or `blocked`.
  Compare report times only with earlier ones from the same pane, never with this
  machine's clock.
- **Quota fetch:** The timer keeps its interval (`--interval`, five minutes by
  default). It fetches a harness only if it was active since its last fetch began,
  or one of its quota windows has reset since then. Activity stays pending when a
  fetch fails or is paused by a rate limit. Opening the dashboard and `r` fetch
  everything.
- **Failures:** An unreachable machine counts as inactive. Remember what was last
  seen there, so that losing contact is not mistaken for sessions closing. If the
  local Rex server cannot be read, fetch every harness on the timer as today.
- **Indicator:** Only the dot changes. Existing problem indicators take priority.

  ```text
  ●  green   live, active or activity unknown
  ○  dim     live, inactive
  ◐  yellow  stale or cached
  ✕  red     error or missing
  ```

  The quota age stays beside the name and keeps growing while inactive.

## Left to the builder

- Module boundaries, timeouts, and how Rex reads are batched.
