# tokens: sync quota history across Rex hosts

## Intent and why

Quota belongs to the account, but `tokens` only learns from the machine it runs
on. Every machine should show pace markers based on all usage, starting with the
Codex history already in the other machines' session logs.

## Goals, non-goals, and anti-goals

- **Goals:**
  - Each machine keeps its own complete local `history.sqlite`: what it recorded
    plus what it pulled. There is no central database.
  - `tokens` pulls from the other Rex hosts in the background when it opens.
    `tokens --sync` does the same by hand, without a TTY.
  - Each peer imports its own Codex logs before answering, so the first sync
    also recovers past history.
  - 5h windows are compared only with 5h windows, and weekly with weekly.
- **Non-goals:**
  - Daily token counts, historical or across machines. Follow-up.
  - Quota backfill for Claude and `agy`; their transcripts hold no percentages.
  - Recording which machine a reading came from.
  - Background timers or daemons.
- **Anti-goals:**
  - Delaying or crashing the dashboard because a peer is asleep.
  - Copying raw transcripts or credentials between machines.
  - Leaving sessions behind on peers.

## Constraints

- `rex cp` fails on the Mac Mini, whose Rex server has no file support. Send the
  summary as terminal text and read it with `rex capture`.
- Host-list entries are not machines. Deduplicate by `whoami` host ID and skip
  this machine, as `git-sync` does.
- No new dependencies. Merge logic is tested with in-memory SQLite and a fake
  process runner, never real hosts.
- Assumes all machines use the same accounts. Verified for Codex and Claude on
  2026-12-29; not checked for `agy`.

## Approaches

1. **Each machine pulls summaries from its peers (chosen).** Small transfers, no
   writes to another machine's merged history, and always-on machines pass data
   along. A machine is only as fresh as its last pull.
2. **Copy raw transcripts and backfill locally.** Reuses the importer unchanged,
   but moves about 5 GB and duplicates private transcripts.
3. **One shared database on an always-on host.** One source of truth, but the
   dashboard would depend on the network and that host.

## Design

- **Export:** `tokens --export` runs the Codex backfill into the local history,
  then prints one versioned, compressed, delimited payload of windows and bin
  samples.
- **Sync:** `tokens --sync` backfills locally, runs the export on each peer in
  parallel in a temporary Rex session, merges each payload, and closes the
  session. It prints one line per host and exits nonzero if any host failed.
- **Merge:** Validate the whole payload before writing, and apply each peer's
  payload in one transaction. Match windows by harness, bucket, duration, and
  reset time within the existing tolerance. For each bin keep the reading with
  the newest `sampled_at_ms`; on a tie keep the higher percentage. Then replace
  any bin whose reading is older than one in an earlier bin of the same window,
  so one machine's carried-forward reading cannot hide usage seen by another.
  Repeating a sync, or changing the order of peers, does not change which
  reading wins.
- **Window lengths:** Older Codex logs store weekly windows under the
  `codex:primary` ID now used for 5h. Window matching and baseline queries also
  filter on `duration_ms`. No schema change.
- **Dashboard:** Sync starts after the first render and never blocks input. When
  it finishes, pace markers are recomputed. Failures show a short, non-fatal
  warning naming the unreachable machines.
- **Rollout:** Deploy to all four machines, then run `tokens --sync` on each.

## Left to the builder

- Payload encoding details, timeouts, and exact output wording.
