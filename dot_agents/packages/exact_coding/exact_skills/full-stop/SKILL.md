---
name: full-stop
description: Use when the user says 'full stop', even as a closing "Full stop." that reads like emphasis
---

# Full Stop

Take the task end-to-end **locally** until the branch/worktree is clean,
rebased, proved, and ready for the user to merge — and **stop at the gate**.
Never merge, push, or open a PR unless explicitly asked.

## Version control

Detect the version control system before acting:

- **Jujutsu** (a `.jj` directory exists, even when colocated with Git): rebase
  locally onto `'trunk()'` with `jj rebase -b <change> -d 'trunk()'`.
- **Git**: determine the local base branch (if `git config --get "branch.<branch>.wt"`
  succeeds, use its recorded `base`; otherwise use local `main` or `master`) and
  rebase locally with `git rebase <base>`.

Work locally by default. Do **not** push branches or open pull/merge requests
unless the user explicitly asks for them.

## Permissions and guardrails

- You MAY commit and rebase locally on this task's branch/bookmark.
- You MAY run direct proof and verification without asking first (tests, app,
  dev server, browser, device), overriding ask-first test rules (not repo rules
  on *how* to test or what permanent tests to keep).
- **NEVER merge** into the base/default branch, **NEVER push** to a remote,
  **NEVER open a PR/change request**, and **NEVER run `clean-merge` or close
  the pane** — even if the prompt also says "make sure this lands cleanly",
  "ship it", or "ready to land". **"Full stop" always overrides implied merge
  or push language.**

## Steps

1. **Finish the change:** Create a branch/bookmark if on the default branch.
   Make the smallest change that solves the goal.
2. **Prove it:** Verify every change directly (repro before/after, repo checks,
   or running the app for UI/runtime work). Delete temporary repro tests unless
   they clear the repo's testing bar.
3. **Audit and rebase locally:**
   - Review your diff for bugs, leftover debug artifacts, and scope creep; keep
     the change minimal.
   - Check the local base branch for new commits; if behind or conflicting,
     rebase onto the latest local base and re-run proof.
4. **Stop at the gate:** Confirm locally that:
   - the working tree is clean and all intended changes are committed on the
     feature branch/bookmark,
   - the branch is up to date with the local base branch and merges cleanly
     without conflicts, and
   - all direct proof and relevant checks pass on the latest commit.
   Hand off without merging, pushing, opening a PR, or closing the pane.

## On pushback

If the user pushes back in any way (disagrees, asks for changes, or questions
any part of the diff), stay on the feature branch (do not merge or push),
investigate and iterate locally, re-prove every fix, and re-confirm the gate
before handing back.

## Handoff and blockers

Always include every item below in your handoff report:

- **Branch & base** (and worktree path if in a worktree)
- **Head SHA / change ID**
- **Readiness state:** `ready` / `blocked`
- **Proof:** direct verification and checks run on the final commit
- **Risks:** remaining risks or follow-ups (or `none`)
- **Gate confirmation:** explicit statement that the branch is **unmerged**,
  **unpushed**, clean, and ready to merge locally (for example via
  `clean-merge`)

If blocked (cannot prove the change, ambiguous goal, or out-of-scope action),
stop and ask the user with concrete options (recommendation first).
