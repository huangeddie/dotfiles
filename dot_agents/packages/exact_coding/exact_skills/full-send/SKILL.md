---
name: full-send
description: Use when the user explicitly says 'full send'
---

# Full Send

Complete the task end-to-end unattended, from current state through a merged
change request and workspace cleanup. Only assume this autonomy when the user
explicitly says "full send".

## Version control and forge

Detect the version control system before acting:

- **Jujutsu** (a `.jj` directory exists, even when colocated with Git): fetch
  with `jj git fetch`, rebase with `jj rebase -b <change> -d 'trunk()'`, and
  push with `jj git push` (refuses to overwrite a moved remote bookmark).
- **Git**: fetch with `git fetch`, rebase with `git rebase`, and push with
  `git push --force-with-lease`.

A "change request" is the forge's unit of review: a GitHub or Forgejo pull
request, a GitLab merge request, and so on. Use the repo's forge CLI (for
example `gh`, `glab`, `tea`). If the repo has no remote forge, prove the change
and go straight to **Clean up** using the `clean-merge` skill for the local
merge and cleanup.

## Permissions granted

- Merge the change request once the **Merge gate** passes (never `--admin`).
- Commit, push, rebase, and force-push this task's branch/bookmark with lease
  protection after a rebase.
- Run whatever direct proof or tests the change needs without asking first
  (including browser, simulator/device, app, or dev-server checks). This
  overrides ask-first test rules, not repo rules on *how* to test or what
  permanent CI tests to keep.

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
4. **Monitor CI and reviews to green:**
   - Watch checks using the forge CLI (e.g. `gh pr checks <n> --watch`) or a
     harness-native timer/scheduler — **never** write raw `sleep` polling loops.
   - Act only on checks and comments newer than your latest push.
   - Verify every bot or reviewer finding against the actual code before editing
     anything, and separate real bugs from CI flakes.
   - Do not wait for or gate the merge on advisory-only review bots (such as
     CodeRabbit); fix real bugs they catch, and dismiss false positives or
     out-of-scope nits with a clear written reason before resolving the thread.
   - Prove every fix before pushing. Keep the change small: if review-driven
     edits start growing the diff meaningfully, **stop immediately and check
     with the user**.
5. **Merge:** When every condition in the **Merge gate** passes on the latest
   head, merge via the repo's normal method (never `--admin`). If a merge queue
   or auto-merge is used, keep watching until the forge shows the change request
   as **merged** — never finish while merely queued.
6. **Report:** Share the change request link, merge commit/change ID, proof,
   and decisions made.
7. **Clean up:** After the change request is confirmed merged on the forge and
   you have shared the report, apply the `clean-merge` skill to remove the
   worktree/branch and close your multiplexer pane. Because the forge already
   merged the change request, skip the local merge step, fast-forward/pull the
   base branch in the canonical checkout, and if the forge squash- or
   rebase-merged so `git branch -d` refuses, verify the change request is merged
   on the forge before deleting the local branch with `git branch -D` (in
   Jujutsu, run `jj git fetch` and `jj workspace forget`).

## Merge gate

All MUST be true on the latest commit before merging:

- Proof covers every change in the diff.
- Required checks are green and review bots finished (each finding fixed or
  dismissed with a written reason; ignore bot "needs human review" stamps if
  confident).
- No human review still requests changes.
- Branch is up to date with the default branch and mergeable — fetch the default
  branch and check; `BEHIND`, `DIRTY`, or overlapping new base commits mean
  rebase and re-verify before merging.

## Asking the user

If blocked (cannot prove the change, merge gate cannot pass, ambiguous goal,
obsolete change request, or out-of-scope action such as prod/data deletion),
stop watching and ask the user with:

- the change request link,
- the blocker, and
- concrete options (**recommendation first**).

Decide everything else yourself and list those calls in the final report.
