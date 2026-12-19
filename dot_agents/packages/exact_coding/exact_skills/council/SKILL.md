---
name: council
description: Use when the user says 'council' or 'council N' to get multi-provider code or design reviews
---

# Council

Run parallel read-only reviews across your configured providers via the
`council` CLI (`~/.config/council/config.toml`), verify every finding against
the actual code, and iterate until the review bar is met.

## Pre-audit

Before running a round:

- Address outstanding review comments on the current change request (if any).
- Fix known issues (skip fixes to code being replaced).
- Run relevant repo checks so reviewers evaluate working code.

## Running a round

1. **Check available providers (when needed):** Run `council --list` to see the
   providers configured in `~/.config/council/config.toml` and which CLIs are on
   `PATH`. By default `council` runs every configured provider whose CLI is
   installed; pass `--providers <a,b>` when the user names specific providers.
2. **Write the review prompt to a temp file** (for example via `mktemp`):
   - State the goal, review scope, and proof/verification already performed.
   - Include the diff or changed-file paths and relevant excerpts directly in
     the prompt so read-only delegates without shell access (such as `pi`
     restricted to `read,grep,find,ls`) can inspect everything accurately.
   - For code reviews or `council N`, ask each delegate for a numeric score out
     of 10 (`X/10`).
   - Instruct delegates to flag low-value or redundant tests and **not** deduct
     points for missing permanent tests on narrow fixes or UI polish when direct
     proof is provided.
3. **Fan out in parallel:**

   ```sh
   council --prompt-file "$prompt_file"
   ```

   Wait for the full command to finish before editing any files. Do not edit
   code mid-round while delegates are still running.

## Processing findings and looping

- **Verify every finding against the actual code** before changing anything;
  discard hallucinated files, nonexistent symbols, and false positives.
- **Fix real bugs** and run fresh rounds until every participating delegate hits
  `N/10` (for `council N`) or is satisfied.
- **Fight scope creep:** Never add tests or helpers just to chase nits or higher
  scores. If review-driven edits start growing the diff meaningfully, stop
  immediately and check with the user.
- **Partial failures:** If a provider exits non-zero or times out, report its
  status rather than silently omitting it.

## Reporting

Report all round results in the thread.

If a change request (GitHub PR, GitLab MR, Forgejo PR, etc.) is open, **edit
the change request description** — do **not** post a review comment — and place
or update this exact section immediately before any final attribution line:

```markdown
## Council review

Rounds: 2

| Delegate | Round 1 | Round 2 |
| --- | --- | --- |
| Claude Opus | 7/10 | 9/10 |
| Gemini | 8/10 | 9/10 |
| GPT | 7/10 | 10/10 |
```

- Use each provider's configured label in the `Delegate` column.
- Write `no score` when a delegate omits a numeric score; never invent or infer
  a score.
