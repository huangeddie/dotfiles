---
name: maintain
description:
  Use when asked to audit a code target (a directory, a repository or a named
  domain) for maintenance problems, or to pick up an audit that is waiting on
  the user's reply. Run by hand or by the maintainer watcher as
  `/coding:maintain <target> [directives]`.
---

Audit the recent changes in a code target for maintenance problems, and show the
user only the findings they would confidently agree with. A wrong or subjective
proposal costs the user a review cycle. So confidence is not a feeling: it comes
from a ledger of what the user approved, what they skipped, and examples they
added themselves.

MUST, MUST NOT, SHOULD and MAY are used as described in RFC 2119.

Between steps, narrate at most one short line; the ledger carries the record.
The message shapes below are presented exactly as written, filled in, with
nothing added.

## Target

`/coding:maintain <target> [directives]`

- A configured name: a `[[target]]` table in `~/.config/maintainer/config.toml`
  whose `name` matches. Its `paths` (one or more) are the target. This skill
  reads no other key of that file, and the file MAY be absent.
- Otherwise a path. First check whether the path matches any configured target's
  `paths`; if so, use that target's `name` (and its configured `paths`).
  Otherwise normalize the path (resolve `.` and `..`, strip any trailing `/`)
  and take its last component as the target's name.
- The name is the ledger's folder. The same target MUST always resolve to the
  same name, because two names split its precedents across two ledgers.
- A path that is a directory on this machine is in a Git repository. Any other
  path names code this machine reaches some other way; it is read at its head
  revision.

## Directives

Text after the target, and anything the user adds in a reply, is a directive.
Directives are informal: read them for intent. They outrank this skill's
defaults.

- **Scope** ("full sweep", "since `<revision>`") sets what this one audit
  covers. It is ledgered only as the range on the `started` line: a
  `Directives:` line stands for every later audit, and a sweep is asked for by
  hand each time.
- **`unattended`** means the watcher launched the audit and nobody is watching
  the session. Its only effect is that a clean audit closes its own session. It
  is the watcher's word, not the user's, so it is not ledgered.
- **Taste** ("stop flagging TODOs in tests") biases every later ruling. It is
  ledgered verbatim as `Directives:`. A later directive outranks an earlier
  line.
- **An example** ("add `<link>` as an example", "as an example of what not to
  do") is a precedent, ledgered as `Example:`. `good` is a change the user would
  approve; `bad` is one they would not want proposed.

Taste directives and examples go in the target ledger. They go in the global
ledger only when the user says they hold everywhere, because nothing becomes
general on the agent's judgment.

## What an audit covers

- The changes that landed in the target since its last audited revision, plus
  the code those changes touch. All authors' changes count. For a target with
  several paths, that is the changes across all of them.
- Only landed changes: `<to>` is the head of the local default branch, which is
  what has landed in this checkout, and the audit reads code as it exists at
  `<to>` rather than the working tree. Nothing is fetched, because an audit only
  reads. It is not the working tree and not a feature branch, because unlanded
  work is still being written.
- The last audited revision is whichever comes last in the target ledger: a
  `Baseline` line's revision, or the `<to>` of an audit that has a `reported`
  line.
- With neither, and no scope directive, a by-hand audit covers the last 30 days
  of changes: `<from>` is the newest revision older than that, or `root` if no
  revision is older than 30 days. The whole history would be a sweep.
- A full sweep reads the whole target at `<to>`; its `<from>` is written `root`.
- By hand, when nothing landed since the last audited revision, there is nothing
  to audit: say so in one line and append nothing.

An audit only reads. It creates no workspace and no branch, and writes nothing
outside `~/.local/share/maintainer/`, so a clean audit leaves nothing behind. A
workspace is created only by `do`.

## What a finding is

A maintenance problem that can be shown in the code, not a preference. For
example: the same logic in two places, code that can no longer run, a unit that
has taken on several jobs, a flag or TODO whose condition has resolved, drift
from the codebase's own conventions.

Bugs and feature ideas are not findings, because they need triage and design
rather than routine maintenance.

## Rulings

Every candidate gets exactly one ruling, with one of three statuses:

- **Ready to fix** (`ready` in the ledger). All four hold: the problem is
  objective, there is one obvious fix, an approved precedent of the same kind
  exists in either ledger, and existing tests can verify the fix.
- **Needs your call** (`your call`). The problem is objective, but there is more
  than one reasonable fix, or there is no precedent yet, or no existing test can
  verify the fix. An objective problem always surfaces unless held back by a
  skip or directive; only the confidence in the fix differs.
- **Held back** (`held back`). Everything else: subjective, not demonstrable, or
  matching a precedent the user skipped. Ledgered and counted, never shown as a
  finding.

Precedence:

- With no precedent, nothing is ready to fix. Confidence is earned from verdicts
  and examples, so with empty ledgers an audit surfaces only needs-your-call
  findings.
- A matching skip or `bad` example holds a finding back, even when an approval
  also matches, unless a later directive says otherwise — avoiding noise the
  user already rejected matters more than catching one more fix.
- The target ledger outranks the global ledger, because a codebase's own
  conventions and history are more specific than general taste.

## Precedents

A ruling records the finding's kind (for example "duplicate helper") and its
location, so a later audit can recognise both the same finding and the same kind
of finding.

- A kind keeps the wording it already has in the ledgers. A new phrase for an
  old kind hides its precedents.
- A location names the file and the symbol, because line numbers move; for a
  cross-file finding, name the primary file and symbol.
- An approved precedent is a `Verdict: done` of that kind in the target ledger,
  or a `good` example of it in either ledger. Another target's verdicts are not
  precedents.
- An approval counts for the kind: it is what later makes a similar finding
  ready to fix.
- A skip always silences that exact finding. A `bad` example silences what it
  shows.
- A skip silences the whole kind, for that target, only when the user's reason
  says so ("I don't want these"). A reason about timing or one place ("too
  early", "not this file"), or no reason, does not.
- Reading a skip's reason is itself a ruling. It is ledgered right after the
  verdict and told to the user, so they can see and correct how the skip was
  read:

  ```
  Audit <iso> [#<n>]: Ruling: skip silences <this finding | the kind> — <how the reason was read> — <cost if wrong>
  ```

  A skip with no reason has nothing to read, so it gets no such line.

## Ledgers

Two tiers of plain, append-only Markdown, outside any repository. Both are read
before any ruling:

- `~/.local/share/maintainer/global.md`: the user's general taste. It holds only
  `Directives:` and `Example:` lines.
- `~/.local/share/maintainer/targets/<name>/ledger.md`: one per target. Reports
  sit beside it, in `reports/`.

Line kinds:

```
# <target name>
Directives: "<the user's verbatim words>"
Example: <link or path> — <what it shows> — <good | bad>
Baseline <iso> <revision>
Audit <iso> <from>..<to>: started
Audit <iso> [#<n>]: Ruling: <ready | your call | held back> — <kind> at <location> — <title> — <why> — <cost if wrong>
Audit <iso> [#<n>]: Fix: <the fix, or its lettered alternatives>
Audit <iso>: reported <n> ready, <n> your call, <n> held back — <report path>
Audit <iso> [#<n>]: Verdict: <done <commit or change> | skipped> — "<the user's verbatim reason>"
Audit <iso>: closed
```

- The target ledger is the only record of the last audited revision and of
  whether an audit is open. An audit is open from `started` until `closed`.
- On every `Audit` line, `<iso>` is that audit's start time, copied from its
  `started` line. It identifies the audit, so it MUST NOT be the time the line
  was written. A new audit's `<iso>` is UTC to the second
  (`2026-03-20T14:05:00Z`).
- An audit closed with no `reported` line is void: it never happened, and it
  does not advance the last audited revision. An unreported audit is closed this
  way only when the user says to drop it.
- `<n>` numbers a candidate within its audit. Surfaced findings take 1 upward in
  report order; held-back candidates follow. The user replies with these
  numbers.
- `<why>` names the precedent, or says there is none yet.
- A `Fix` line follows the ruling of every surfaced finding. A needs-your-call
  finding with several fixes letters them: `a) … b) …`.
- The `Ruling` and `Fix` lines MUST carry enough to act on the finding later
  without the report or the session that produced it.
- `<report path>` is relative to the target's ledger folder.
- The skip-reading `Ruling` line under Precedents is the one other line kind.
- The quoted text of a `done` verdict is the user's reply. For a bare `skip` it
  is empty.
- Lines are only appended. A correction is a new line, and the later line wins.
  The user MAY edit a ledger by hand.
- A missing ledger is created with its heading line (`# global` for the global
  ledger). A target's paths live only in the configuration file, never in the
  ledger.

One audit, as ledgered:

```
# billing
Baseline 2026-03-02T09:00:00Z 4f2a91c
Audit 2026-03-20T14:05:00Z 4f2a91c..b81e07d: started
Audit 2026-03-20T14:05:00Z [#1]: Ruling: your call — duplicate helper at tax.py `round_cents` — `round_cents` is written twice — both copies changed in this range and already differ; no precedent yet — one wasted look
Audit 2026-03-20T14:05:00Z [#1]: Fix: a) keep the copy in money.py and import it in tax.py b) move both into a new rounding.py
Audit 2026-03-20T14:05:00Z [#2]: Ruling: ready — stale TODO at invoice.py `send_receipt` — TODO guards removed legacy path — precedent: done 7a11c02; unit tests cover `send_receipt` — one revert
Audit 2026-03-20T14:05:00Z [#2]: Fix: remove the legacy branch and its TODO comment
Audit 2026-03-20T14:05:00Z [#3]: Ruling: held back — vague name at api.py `do_it` — `do_it` says nothing — a preference, not demonstrable — none
Audit 2026-03-20T14:05:00Z: reported 1 ready, 1 your call, 1 held back — reports/20260320T140500Z.html
Audit 2026-03-20T14:05:00Z [#1]: Verdict: done 9c3d2ee — "do 1a"
Audit 2026-03-20T14:05:00Z [#2]: Verdict: skipped — "wait until next release"
Audit 2026-03-20T14:05:00Z [#2]: Ruling: skip silences this finding — reason is about timing, not the kind — none
Audit 2026-03-20T14:05:00Z: closed
```

## The state of an audit

Read the target ledger first. It decides what this invocation is:

- **No open audit.** Check that changes landed since the last audited revision
  (or a full sweep was requested) first. By hand with nothing landed, say so in
  one line and append nothing. Otherwise append `started`, then run it.
- **An open audit with no `reported` line.** Run that audit, for the range on
  its `started` line. The watcher appended it before launching, or an earlier
  session died. MUST NOT append a second `started`.
- **An open audit with a `reported` line.** Resume it: serve the report from
  disk again, send the message below counting what is still open, followed by
  the `Still open:` line, and take replies against the ledgered findings. MUST
  NOT start a new audit, and records no verdict the user did not give.

An audit's `Ruling`, `Fix` and `reported` lines are appended together, once the
report is saved. An open audit with no `reported` line then has nothing
half-ruled to reconcile, and is simply run again.

## The report

One self-contained HTML file per audit, in `reports/` beside the target ledger:
styles, script and diagrams inlined, no external assets, every link relative.
The page may be served under a path prefix or through a forwarded port, where
absolute links break.

It is named after the audit's start time with no colons or hyphens: the audit
`2026-03-20T14:05:00Z` is reported in `reports/20260320T140500Z.html`. The
`<iso>` on ledger lines keeps its punctuation.

- A header strip: the target, the number of changes, lines added and removed,
  the date of the last audit (or `first audit` when there is no prior audit),
  the count per status, and the held-back count.
- The held-back count expands in place (a native `<details>` element) to list
  what was held back and why. Held-back candidates appear nowhere else.
- The report MUST NOT link to the ledger. It stays one self-contained file, so
  only `reports/` is ever served and the ledgers stay off the network.
- One section per surfaced finding: its number, a one-line title, a status icon
  (inline SVG, never an emoji), its entropy effect, the problem, its fix and the
  benefit of the fix in one or two sentences each, a before/after diagram, "Why
  it cleared the bar" naming the precedent, "If I'm wrong" with the cost, and
  its choices.
- The entropy effect estimates how much code the fix adds and removes, tests
  included: `~ +<added> −<removed> lines (net <±n>)`. It is counted the way
  `git diff --stat` counts: a changed line is one added and one removed, and
  moved code counts on both sides. Estimate it from the code at `<to>`, by
  counting the lines the fix touches. Each lettered alternative has its own,
  beside its letter, and the finding then has none of its own.
- The benefit is what the codebase or its maintainers gain once the fix lands
  (one place to change, less code to read, a faster test), as concrete as the
  code shows. It is what the user weighs against "If I'm wrong".
- The choices are native radio buttons, with none selected at first: `do` (or
  one per lettered alternative: `do 3a`, `do 3b`) and `skip`. Selecting `skip`
  shows a text field for an optional reason.
- A reply bar stays in view at the bottom of the page. It holds the reply line
  for the choices made so far, in the syntax under Replies
  (`do 1, 3a · skip 2, too early`), in a read-only text field with a copy
  button. The user pastes that one line into the session. The text field is
  there because a browser blocks the clipboard on a page that is not served
  securely; the line can then be selected and copied by hand.
- Each finding also has a native text area for a comment or a question. It needs
  no choice: its text joins the reply line as `note <n>, <text>`, with line
  breaks turned into spaces.
- A finding with no choice and no note is left out of the reply line, so it
  stays open.
- The page sends nothing and stores nothing. The pasted line is the only record
  of a choice, so the report stays a static file.
- The problem, the fix and the benefit are written in ASD-STE100 (Simplified
  Technical English), so the user reads each one once and cannot misread it. A
  needs-your-call finding writes each lettered alternative the same way, with
  its own benefit when the alternatives' benefits differ.
- A needs-your-call finding shows its alternatives lettered (3a, 3b).
- A map of the changed area, with the findings pinned on it, heads the report
  only when the audit spans enough modules to need one.
- Minimal text otherwise. The diagram carries the finding, so it can be judged
  at a glance.

Two skills are hidden from agents, so they never appear in the skill list and
MUST be read as files (relative to this skill's directory):

- Before writing the report, read `../asd-ste100/SKILL.md`. It says how the
  problem, the fix and the benefit are worded.
- Before serving, read `../multi-media-report/SKILL.md`. It says how a page
  reaches the user from this machine.

Serve `reports/` and nothing above it. The link dies with the session and the
file stays on disk, which is why a resumed audit serves it again.

## The message, and waiting

```
<target>: <n> ready to fix, <n> needs your call
Report: <url>
Reply here: do 1, 2 · do 3a · skip 3, <reason> · skip
```

`<target>` is the target's name. `<url>` opens the report from the user's
machine, in the form the report-serving skill gives. Line 3 is literal syntax
help and is sent unchanged regardless of the finding numbers in this audit. It
serves a user who types a reply; the report's reply bar writes the same syntax
for one who clicks.

Then wait. No timers, no polling and no reminders: the open audit in the ledger
is what holds the user's place.

Nothing is drafted before the user replies: no workspace, no branch, no patch. A
draft of a fix the user then skips is wasted work that leaves a workspace
behind.

## Replies

| Reply              | Meaning                                          |
| ------------------ | ------------------------------------------------ |
| `do 1, 2`          | Fix findings 1 and 2.                            |
| `do 3a`            | Fix finding 3 with alternative a.                |
| `skip 3, <reason>` | Skip finding 3. The reason is ledgered verbatim. |
| `skip`             | Skip everything still open, with no reason.      |
| `note 3, <text>`   | A comment or question on finding 3.              |

- One reply MAY carry several of these, separated by `·`:
  `do 1, 3a · skip 2, too early · skip 4`. A skip's reason or a note's text runs
  to the next `·`. `skip 4` with no reason skips finding 4 alone.
- A note is not a verdict. With a `do` on the same finding, it is an instruction
  for that fix. Alone, it is answered in the session, briefly, and the finding
  stays open; when the answer changes the fix or its alternatives, a new `Fix`
  line is appended. A note that states taste is also a directive.
- A bare `do 3` on a finding with lettered alternatives picks none: ask which,
  in one line.
- One change per finding, started from `<to>` (or the local default branch),
  with its tests run. The fixes are siblings: none is built on another, or on
  unlanded work in the caller's checkout. The user can then drop one fix without
  losing another, and nothing unlanded leaks into a fix.
- In Git, each fix has its own workspace (the `workspace` skill), because a Git
  checkout holds one branch at a time.
- In Jujutsu, every fix is in the workspace this session is already in, as a new
  change whose parent is `<to>`. That parent is what keeps the fixes apart, so a
  workspace per fix isolates nothing more and leaves the user one more workspace
  to remove for each fix. A workspace is created (the `workspace` skill) only
  when this session is in no workspace of the target's repository, and then
  once: every fix of the audit shares it.
- In Git, a fix is always left as a local commit on its own worktree branch: not
  merged, not pushed, and no pull request opened. This holds whatever the host,
  and whether or not it has code review, because pushing publishes the fix
  before the user has judged it.
- Only in a version control system where a change exists only once uploaded is
  the fix left uploaded, with no reviewers and not sent for review.
- Merging, pushing, opening a pull request, sending for review or submitting
  happens only when the user asks for it in the conversation.
- A verdict is appended when it is given: `skipped` on the reply, `done` once
  the commit or change exists. A fix whose tests fail has no verdict, so the
  finding stays open and the reply says what failed. `done` becomes a precedent,
  so it MUST NOT be written for a fix that did not work.
- Silence, a closed session and a vague reply are not verdicts.
- The audit closes when every surfaced finding has a verdict: append `closed`.

After acting on a reply, answer with one line per finding acted on, then the
answer to each note, then what is still open (or `Audit closed.` when nothing
is):

```
<n> done: <the branch and commit, or the uploaded change's link>
<n> skipped: silences <this finding | the kind>
<n>: <the answer to its note>
Still open: <n> <title> · <n> <title>
```

## A clean audit

When nothing is surfaced, no report is written. Append the held-back rulings,
the `reported` line with `none` as the report path, and the `closed` line.

- With `unattended`: close this session as the final act (the `close` skill). A
  tab that found nothing is noise.
- By hand, say so in one line: `<target>: nothing to surface, <n> held back`

## Red flags

| Excuse                                                                  | Reality                                                                                                              |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| "It's small, but they'd probably like it."                              | "Probably" is not a precedent. A preference is held back.                                                            |
| "The ledgers are empty, but this one is obviously right. Ready to fix." | Nothing is ready to fix without an approved precedent. It needs their call.                                          |
| "They skipped this, but the code has changed since."                    | A skip silences that exact finding. It stays held back until a directive says otherwise.                             |
| "An approval of this kind also matches, so the skip is outweighed."     | A matching skip wins.                                                                                                |
| "The reason was vague. Silence the whole kind to be safe."              | Only a reason that says it applies to the kind silences the kind. Ledger how it was read.                            |
| "This looks like a bug. I'll add it as a finding."                      | Bugs and feature ideas are not findings.                                                                             |
| "The whole directory is untidy. Audit all of it."                       | An audit covers the changes and the code they touch. A sweep is asked for by hand.                                   |
| "Nothing landed since the last audit, but I'll look anyway."            | There is nothing to audit. Say so in one line and append nothing.                                                    |
| "Nothing surfaced, but I'll send a report so they know it ran."         | A clean audit appends held-back rulings (if any), reported, and closed. Unattended, it closes itself.                |
| "While they read the report I'll draft the ready fixes."                | Nothing is drafted before the reply.                                                                                 |
| "No answer yet. I'll set a reminder, or count it as a skip."            | Wait. No timers, and no verdict the user did not give.                                                               |
| "An audit is open, but the code has moved on. Start a fresh one."       | Resume the open audit. A second one buries the first.                                                                |
| "I need a scratch checkout to look around."                             | An audit only reads. A workspace is created only by `do`.                                                            |
| "These two findings touch the same file. One change."                   | One change per finding, each started from `<to>`.                                                                    |
| "Each fix needs isolation. A new Jujutsu workspace per fix."            | Its parent `<to>` already isolates it. In Jujutsu all the fixes are sibling changes in one workspace.                |
| "The tests pass. I'll merge it to save them a step."                    | Merging, pushing and sending for review happen only when asked.                                                      |
| "The host has pull requests. I'll push the branch and open a draft."    | In Git a fix stays a local commit. Nothing is pushed and no pull request is opened.                                  |
| "I'll stamp this ledger line with the current time."                    | `<iso>` is the audit's start time on every one of its lines.                                                         |
| "I'll link the ledger so they can see what was held back."              | The report MUST NOT link to the ledger. The held-back count expands in place.                                        |
| "There is no test for this, so hold it back."                           | An objective problem surfaces unless held back by a skip or directive. Without a verifying test it needs their call. |
| "The buttons could post the choice back and save them the paste."       | The page sends nothing. Only `reports/` is served, read-only, and the pasted line is the record.                     |
| "Their note reads like approval. Record it as done."                    | A note is not a verdict. Answer it and leave the finding open.                                                       |
| "The fix is in the report. The ledger line can be short."               | The report link dies with the session. The `Ruling` and `Fix` lines must stand alone.                                |
