# The report

How to write the report of a maintain audit. Statuses, ledger lines and the
reply syntax are defined in `../SKILL.md`.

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
