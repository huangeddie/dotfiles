---
name: catch-up
description: Trigger this if the user says 'catch up' or 'catch me up'.
---

# Catch Up

Get the user back into flow on an old thread with minimal cognitive load, or
clear it out if the work is no longer needed.

A "catch up" request authorizes closing this thread's own change requests and
issues, posting the teammate handoff comment, rebasing and force-pushing this
thread's own branch with lease protection, and cleaning up task-started
resources. Never merge or close a teammate's change request.

## Version control and forge

Detect the version control system before acting:

- **Jujutsu** (a `.jj` directory exists, even when colocated with Git): fetch
  with `jj git fetch`, rebase with `jj rebase -b <change> -d 'trunk()'`, compare
  with `jj interdiff`, and push with `jj git push`, which refuses to overwrite a
  remote bookmark that moved unexpectedly.
- **Git**: fetch with `git fetch`, rebase with `git rebase`, compare with
  `git range-diff`, and push with `--force-with-lease` against the pre-rebase
  head SHA.

A "change request" is the forge's unit of review: a GitHub or Forgejo pull
request, a GitLab merge request, and so on. Use the forge's CLI (for example
`gh`, `glab`, `tea`) when one is configured. If the remote has no forge or no
change request exists, skip the steps that need one and judge from the branch
and default branch alone.

## 1. Check if the work is still needed

Fetch the latest remote and verify against the forge (if any) and the current
default branch:

- Was our change request already merged or closed, or our change already on the
  default branch?
- Does the problem still exist on the default branch (not fixed, removed, or
  obsoleted by newer architecture)?
- Is a core teammate already further along (merged fix or further-along open
  change request)?
- Is it still significant enough to deserve the user's attention?

Choose **DROP** only when the evidence is clear. Choose **CONTINUE** when the
work is still needed or when dropping is a borderline call.

## 2A. DROP — close, notify, clean up

1. **Close:** Close this thread's open change request(s) and obsolete issues we
   opened, with a one-line reason. If closing in favor of a teammate's _open_
   change request, leave the shared bug/feature issue open for theirs to close.
2. **Notify:** If closed in favor of a teammate's open change request, comment
   on theirs saying ours (link it) was closed in favor of theirs and asking them
   to let the user know directly if theirs won't merge.
3. **Clean up:** Stop task-started processes and resources (dev servers,
   watchers, tunnels, preview processes, temp databases/branches) strictly by
   recorded handle (task ID, PID after checking its command line, DB/branch
   name) — never by port, process name, or pattern. Leave shared data,
   unhandled items, and user-owned uncommitted edits untouched and note them.
4. **Receipt:** If every close and comment succeeded, post a brief receipt. On
   any failure, report the blocker and stop here.
5. **Remove the workspace:** Apply the `clean-merge` skill's cleanup without
   merging: the dropped branch is unmerged, so delete it with `git branch -D`
   (in Jujutsu, `jj abandon` its changes and `jj workspace forget` the
   workspace). If no workspace was task-started, close only your pane with the
   `close` skill.

## 2B. CONTINUE — modernize and ELI5

1. **Modernize:**
   - Check base-branch changes since divergence for conceptual conflicts
     (changed APIs, invariants, or deleted/moved paths) — a clean rebase does
     not prove the implementation still fits.
   - If the goal still holds but the implementation no longer fits, stop before
     pushing and note the smallest credible rewrite in the ELI5.
   - Otherwise rebase onto the freshly fetched base (in Git, use a disposable
     worktree if the active one has uncommitted user edits), verify intent with
     the interdiff/range-diff, run focused checks for the touched area, and push
     with lease protection.
   - With nothing pushed yet, rebase the local change onto the latest base and
     leave uncommitted edits untouched.
2. **ELI5:** Summarize in plain English so the user can scan it in 15 seconds
   (no commit logs or diff play-by-play):
   - **What this is:** one sentence on the problem and why it still matters.
   - **Where it's at:** change request/issue link (if any), what's built,
     rebase/rework status, and live CI/review state.
   - **What's left:** 1–3 bullets on actual blockers or remaining work.
   - **Next step:** one concrete action or single decision, recommendation
     first.
