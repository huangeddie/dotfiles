---
name: full-send
description: Use when the user explicitly says 'full send'
---

# Full Send

Complete the task end-to-end unattended **locally**, from current state through
verification, local merge into the base branch, and workspace cleanup via
`clean-merge`. Only assume this autonomy when the user explicitly says "full
send".

## Version control

Detect the version control system before acting:

- **Jujutsu** (a `.jj` directory exists, even when colocated with Git): rebase
  locally onto `'trunk()'` with `jj rebase -b <change> -d 'trunk()'`.
- **Git**: determine the local base branch (if `git config --get "branch.<branch>.wt"`
  succeeds, use its recorded `base`; otherwise use local `main` or `master`) and
  rebase locally with `git rebase <base>`.

Work locally by default. Do **not** push to a remote or open a pull/merge
request unless the user explicitly asks for it.

## Permissions granted

- Commit and rebase locally on this task's branch/bookmark.
- Run whatever direct proof or tests the change needs without asking first
  (including browser, simulator/device, app, or dev-server checks). This
  overrides ask-first test rules, not repo rules on *how* to test or what
  permanent tests to keep.
- Merge locally into the base branch and clean up the worktree, feature branch,
  and multiplexer pane via the `clean-merge` skill once the **Merge gate**
  passes.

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
4. **Verify the Merge gate:** Confirm every condition in **Merge gate** holds
   on the latest commit.
5. **Report:** Share the branch, head commit/change ID, proof, and decisions
   made before running cleanup (since cleanup closes the pane).
6. **Merge and clean up:** Apply the `clean-merge` skill to merge locally into
   the base branch, remove the worktree and feature branch, and close your
   multiplexer pane. Do **not** push to any remote unless the user explicitly
   asked for a push.

## Merge gate

All MUST be true on the latest commit before merging:

- Working tree is clean and all intended changes are committed on the feature
  branch/bookmark.
- Proof covers every change in the diff and all relevant local checks pass on
  the latest commit.
- Branch is up to date with the local base branch and merges cleanly without
  conflicts.

## Asking the user

If blocked (cannot prove the change, merge conflict or failing checks that
cannot be safely resolved, ambiguous goal, or out-of-scope action such as
prod/data deletion), stop before merging and ask the user with:

- the branch/worktree and head commit,
- the blocker, and
- concrete options (**recommendation first**).

Decide everything else yourself and list those calls in the report.
