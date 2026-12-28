---
name: maintain
description:
  Use when asked to audit the current working directory (CWD) for maintenance
  problems, or to pick up an audit that is waiting on the user's reply.
---

Audit the CWD for maintenance problems, and show the user only the findings they
would confidently agree with. A wrong or subjective proposal costs the user a
review cycle.

The following are metrics we're interested in. For every problem and proposed
solution, explain how it would impact the metrics if applicable.

- File structure
- File size
- Cyclomatic complexity

> File structure is more of a subjective characteristic, which we defer to your
> discretion to identify issues and propose solutions.

## What a finding is

For example: poor file structure, the same logic in two places, code that can no
longer run, a unit that has taken on several jobs, a flag or TODO whose
condition has resolved, drift from the codebase's own conventions.

## Rulings

Every candidate gets exactly one ruling, with one of three statuses:

- **Ready to fix** (`ready` in the ledger). All four hold: the problem is
  objective, there is one obvious fix, an approved precedent of the same kind
  exists in either ledger, and existing tests can verify the fix.
- **Needs your call** (`your call`). The problem is objective, but there is more
  than one reasonable fix, or there is no precedent yet, or no existing test can
  verify the fix. An objective problem always surfaces unless held back by a
  skip or directive; only the confidence in the fix differs.

## The report

One self-contained HTML file per audit. An audit that surfaces nothing writes
none.

Format of the report:

- At the top provide a histogram distribution of the file sizes and cyclomatic
  complexities.
- One section per surfaced finding: its number, a one-line title, its entropy
  effect, the problem, its fix and the benefits of the fix in one or two
  sentences each, "If I'm wrong" with the cost, and its choices.
- The benefits should be framed with respect to the metrics of interest
  described above.
- The choices are native radio buttons, with none selected at first: `do` (or
  one per lettered alternative: `do 3a`, `do 3b`) and `skip`. Selecting `skip`
  shows a text field for an optional reason.
- A reply bar stays in view at the bottom of the page. It holds the reply line
  for the choices made so far, in the syntax under Replies
  (`do 1, 3a · skip 2, too early`), in a read-only text field with a copy
  button. The user pastes that one line into the session. The text field is
  there because a browser blocks the clipboard on a page that is not served
  securely; the line can then be selected and copied by hand.
- The page sends nothing and stores nothing. The pasted line is the only record
  of a choice, so the report stays a static file.
- The problem, the fix and the benefits are written in ASD-STE100 (Simplified
  Technical English), so the user reads each one once and cannot misread it. A
  needs-your-call finding writes each lettered alternative the same way, with
  its own benefit when the alternatives' benefits differ.
- A needs-your-call finding shows its alternatives lettered (3a, 3b).
- A map of the changed area, with the findings pinned on it, heads the report
  only when the audit spans enough modules to need one.
- Minimal text otherwise. The diagram carries the finding, so it can be judged
  at a glance.

## The message, and waiting

```
<n> ready to fix, <n> needs your call
Report: <url>
Reply here: do 1, 2 · do 3a · skip 3, <reason> · skip
```

`<url>` opens the report from the user's machine, in the form the report-serving
skill gives. Line 3 is literal syntax help and is sent unchanged regardless of
the finding numbers in this audit. It serves a user who types a reply; the
report's reply bar writes the same syntax for one who clicks.

Then wait. No timers, no polling and no reminders: the open audit in the ledger
is what holds the user's place.

Nothing is drafted before the user replies: no workspace, no branch, no patch. A
draft of a fix the user then skips is wasted work that leaves a workspace
behind.
