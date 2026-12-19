---
name: full-stop
description: Use when the user says 'full stop', even as a closing "Full stop." that reads like emphasis
---

# Full Stop

Take the task end-to-end until the change request is ready for the user to
merge — and **stop at the gate**. Never merge it.

## Version control and forge

Detect the version control system before acting:

- **Jujutsu** (a `.jj` directory exists, even when colocated with Git): fetch
  with `jj git fetch`, rebase with `jj rebase -b <change> -d 'trunk()'`, and
  push with `jj git push` (refuses to overwrite a moved remote bookmark).
- **Git**: fetch with `git fetch`, rebase with `git rebase`, and push with
  `git push --force-with-lease`.

A "change request" is the forge's unit of review: a GitHub or Forgejo pull
request, a GitLab merge request, and so on. Use the repo's forge CLI (for
example `gh`, `glab`, `tea`).

## Permissions and guardrails

- You MAY commit, push, rebase, and force-push with lease protection on this
  task's branch/bookmark.
- You MAY run direct proof and verification without asking first (tests, app,
  dev server, browser, device), overriding ask-first test rules.
- **NEVER merge**, enable auto-merge, enter a merge queue, push to the default
  branch, or delegate merging — even if the prompt also says "make sure this
  lands cleanly", "ship it", or "ready to land". **"Full stop" always overrides
  implied merge language.**
- Disable any existing auto-merge (e.g. `gh pr merge <n> --disable-auto`) and
  remove the change request from any merge queue **before starting** and
  **before each push**.

## Steps

1. **Finish the change:** Create a branch/bookmark if on the default branch.
   Make the smallest change that solves the goal.
2. **Prove it:** Verify every change directly (repro before/after, repo checks,
   or running the app for UI/runtime work). Delete temporary repro tests unless
   they clear the repo's testing bar.
3. **Open the change request:** Fetch and rebase onto the latest default branch,
   then open a ready (non-draft) change request with:
   - a concise problem/fix summary,
   - a `Verification` note (`Tests kept: none` is fine when no permanent test
     was added), and
   - your model/harness attribution line.
   Attach screenshots when they help and you can upload them.
4. **Monitor CI and reviews to ready:**
   - Watch checks using the forge CLI (e.g. `gh pr checks <n> --watch`) or a
     harness-native timer/scheduler — **never** write raw `sleep` polling loops.
   - Act only on checks and comments newer than your latest push.
   - Verify every bot or reviewer finding against the actual code before editing
     anything, and separate real bugs from CI flakes.
   - Do not wait for or gate readiness on advisory-only review bots (such as
     CodeRabbit); fix real bugs they catch, and dismiss false positives or
     out-of-scope nits with a clear written reason before resolving the thread.
   - Prove every fix before pushing. Keep the change small: if review-driven
     edits start growing the diff meaningfully, **stop immediately and check
     with the user**.
   - Fetch the default branch and check whether the change request is `BEHIND`,
     `DIRTY`, or overlapped by new base commits; if so, rebase and re-verify.
5. **Stop at the gate:** Confirm live on the forge that:
   - the change request is open and unmerged,
   - it is up to date with the base branch and mergeable,
   - it is not draft and does not have a `WIP:` title prefix,
   - auto-merge is disabled and it is not in a merge queue,
   - all required checks are green on the latest head, and
   - review bots and human requests are resolved.
   Stop watching and hand off.

## WIP on pushback

If the change request is already open and the user pushes back in any way
(disagrees, asks for changes, or questions any part of the diff), mark it WIP
**immediately — before investigating or editing code**:

1. Check live forge state; if already merged or closed, stop and report
   immediately.
2. Convert to draft (e.g. `gh pr ready <n> --undo`) **and** prefix the title
   with `WIP:` (e.g. `gh pr edit <n> --title "WIP: <title>"`).
3. Confirm auto-merge is off and the change request is not in a merge queue.
4. Keep draft + `WIP:` while iterating or if handing back unresolved. Once
   resolved, proved, and pushed, remove the `WIP:` prefix and mark ready
   (e.g. `gh pr ready <n>`) so CI and bots run on the final head before stopping
   at the gate.

## Handoff and blockers

Always include every item below in your handoff report:

- **Change request link**
- **Head SHA / change ID**
- **Readiness state:** `ready` / `waiting on human approval` / `blocked`
- **Proof:** direct verification and checks run on the final head
- **Review outcome:** summary of bot/human findings fixed or dismissed
- **Risks:** remaining risks or follow-ups (or `none`)
- **Gate confirmation:** explicit statement that the change request is **open**,
  **unmerged**, auto-merge is **off**, and whether it is **draft/`WIP:`**

If blocked (cannot prove the change, ambiguous goal, obsolete change request,
or out-of-scope action), stop watching and ask the user with concrete options
(recommendation first).
