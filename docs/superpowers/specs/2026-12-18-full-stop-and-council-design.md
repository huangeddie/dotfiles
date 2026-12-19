# Adopt `full-stop` and configurable `council` skills

Adopt and customize `full-stop` and `council` from `t3dotgg/tstack` into `dot_agents/packages/exact_coding/exact_skills/` so both work across whichever local harness (`agy`, `claude`, `pi`, etc.) is active, without T3 Code lock-in or pulling in the rest of `tstack`.

## Approaches

### `council` provider configuration and execution

- **Dedicated `~/.config/council/config.toml` + thin Bun runner (chosen):** Manage council providers in `dot_config/council/config.toml`, parsed and executed in parallel by a zero-dependency Bun script (`dot_config/council/run.ts`) exposed via `dot_local/bin/executable_council`. Keeps the review council roster and its non-interactive read-only flags decoupled from `a`'s interactive random-launch pool (`~/.config/agent-launcher/config.toml`), and gives every harness one reliable command to fan out reviews.
- **Extend `~/.config/agent-launcher/config.toml` (rejected):** Reuses one config file across `a`, `agent-fork`, and `council`, but couples interactive launch models with council reviewers and expands `select.ts`'s strict key allowlist with unrelated non-interactive flags.
- **TOML config + skill instructions only, no runner (rejected):** Minimal files, but forces every agent to parse TOML and reconstruct per-CLI non-interactive/read-only flags and parallel shell orchestration on every invocation.

### `full-stop` CI and review monitoring

- **Pure Markdown skill with inlined monitoring and triage rules (chosen):** Keep `full-stop` completely self-contained in `dot_agents/packages/exact_coding/exact_skills/full-stop/SKILL.md` with no bundled scripts. Inline the CI/review triage rules (verify findings against code, act only on feedback newer than latest push, check base-branch drift, fight scope creep) and use native forge CLI check-watching (e.g. `gh pr checks --watch`) or harness-native scheduling. Matches the standalone, VCS/forge-agnostic pattern established by `catch-up` with zero script maintenance.
- **Bundle a stripped-down `pr-wait` Python script inside `full-stop` (rejected):** Enables event-driven GitHub GraphQL watching for specific review bots, at the cost of locking Step 4 to GitHub + Python and maintaining a ~300-line watcher script.

## Goals, non-goals, anti-goals, and constraints

- **Goals:**
  - `full-stop` runs completely independently of `full-send`, `babysit-pr`, `leaving-pr-comments`, and T3 Code.
  - `council` reads its available providers from TOML, skips providers whose CLI is not on `PATH` (like `a`), and fans out read-only delegates in parallel from any harness.
  - Both skills support Git and Jujutsu as well as multiple forges (`gh`, `glab`, `tea`) when applicable.
- **Non-goals:** Adopting other `tstack` skills (`full-send`, `babysit-pr`, `sol-loop`, etc.); automatic merging; T3 Code-specific tool integrations; persistent multi-turn delegate sessions.
- **Anti-goals:** Ever merging, enabling auto-merge, or entering a merge queue in `full-stop`; allowing council delegates to modify files; failing `council` merely because an optional provider CLI is not installed on the current machine; silently swallowing config errors or delegate failures.
- **Constraints:** Zero external runtime dependencies for `council` (built-in `Bun.TOML.parse()` and `Bun.spawn`); MUST work on both macOS and Linux; MUST NOT run live LLM calls in automated unit tests.

## Design

### `council` configuration (`dot_config/council/config.toml`)

Deployed to `~/.config/council/config.toml` (overridable via `COUNCIL_CONFIG`).

```toml
[providers.claude]
label = "Claude Opus"
command = "claude"
args = [
  "--print",
  "--permission-mode",
  "plan",
  "--no-session-persistence",
  "--model",
  "opus",
  "--effort",
  "high",
]
prompt_mode = "stdin"

[providers.gemini]
label = "Gemini"
command = "agy"
args = [
  "--mode",
  "plan",
  "--disable-slash-commands",
  "--model",
  "gemini-4-neon-high",
]
prompt_flag = "--print"

[providers.gpt]
label = "GPT"
command = "pi"
args = [
  "--print",
  "--no-session",
  "--tools",
  "read,grep,find,ls",
  "--model",
  "openai-codex/gpt-6.3-astra:high",
]
prompt_mode = "arg"
```

- Top-level table MUST contain only `[providers]` with at least one `[providers.<name>]` entry. Unknown top-level or provider keys MUST fail validation.
- Each provider MUST define non-empty `label` and `command` strings, and an `args` array of non-empty strings (may be empty if a CLI needs no extra flags).
- Prompt delivery per provider is configured by either:
  - `prompt_flag = "<flag>"` — appends `[prompt_flag, prompt]` to `args` (needed for CLIs like `agy --print <prompt>`), or
  - `prompt_mode = "stdin"` (default when neither is set) — pipes the prompt to stdin, or
  - `prompt_mode = "arg"` — appends `["--", prompt]` to `args`.
- Setting both `prompt_flag` and `prompt_mode` MUST be rejected as invalid config.

### `council` runner (`dot_config/council/run.ts` + `dot_local/bin/executable_council`)

A thin POSIX wrapper at `dot_local/bin/executable_council` invokes `bun --no-install "${XDG_CONFIG_HOME:-$HOME/.config}/council/run.ts" "$@"`, matching `grain`.

- **CLI interface:**
  - `council [--providers <a,b>] [--timeout <seconds>] [--dry-run] [--prompt <text> | --prompt-file <path>]`
  - `council --list` — show each configured provider, its label, command, and whether it is available on `PATH`.
  - `council -h | --help` — show usage and exit `0`.
  - When neither `--prompt` nor `--prompt-file` is given (and not `--list`/`--help`), read the prompt from stdin (rejecting empty prompts).
- **Provider resolution:**
  - By default, select all configured providers whose `command` is found on `PATH`, skipping missing ones. Error if zero providers are available.
  - When `--providers` is passed, validate every requested provider name exists in config and is installed on `PATH`; error clearly on unknown or unavailable requested providers.
- **Execution & output:**
  - `--dry-run` prints each selected provider's label, resolved argv, and prompt delivery mode without spawning processes.
  - Normal execution spawns all selected providers in parallel in `process.cwd()` with an optional per-delegate timeout (default: 600s, configurable via `--timeout`, `0` disables).
  - Prints clearly delimited Markdown sections (one per provider, in config order) containing label, exit status/duration, stdout, and stderr (if any). Exits `0` when all delegates succeed and `1` if any delegate fails or times out (while still printing all collected outputs).

### `council` skill (`dot_agents/packages/exact_coding/exact_skills/council/SKILL.md`)

- Triggers when the user says `council` (including `council N` for a target score out of 10).
- **Pre-audit:** Address outstanding review comments, fix known issues, and run relevant checks first (skipping fixes to code being replaced).
- **Fan-out:** Build a focused, read-only review prompt (including the review scope, diff or changed files so read-only tools without shell access—such as `pi --tools read,grep,find,ls`—have full context, plus the scoring rules: flag low-value/redundant tests, don't deduct for missing permanent tests on narrow fixes or UI polish when proof is provided) and invoke `council --prompt-file <tmpfile>` (passing `--providers` if the user named specific providers).
- **Rounds:** Wait for the round to complete before editing files; verify every finding against the actual code; fix real bugs and run fresh rounds until all delegates reach `N/10` (or are satisfied). Fight scope creep: never add tests or helpers just to chase nits or higher scores; if changes start growing the diff meaningfully, stop and check with the user.
- **Reporting:** Report all results in the thread. If a change request (PR/MR) is open, edit its description (do not post a comment) to include/update the `## Council review` score table before any final attribution line. Write `no score` if a delegate omits one; never invent a score.

### `full-stop` skill (`dot_agents/packages/exact_coding/exact_skills/full-stop/SKILL.md`)

- Triggers when the user says `full stop`, including a closing `"Full stop."`.
- **VCS and forge detection:** Detect Jujutsu (`.jj`) vs Git, and the forge CLI (`gh`, `glab`, `tea`), matching `catch-up`.
- **Permissions and strict guardrails:**
  - Authorized to commit, push, rebase, and force-push with lease protection (`jj git push` / `git push --force-with-lease`) on this task's branch, and to run direct proof/verification without asking first.
  - **MUST NOT** merge, enable auto-merge, enter a merge queue, push to the default branch, or delegate merging. Disable existing auto-merge and leave any merge queue before starting and before each push.
- **Steps (all self-contained):**
  1. **Finish the change:** Create a branch/bookmark if on the default branch; make the smallest change that solves the goal.
  2. **Prove it:** Verify every change directly (repro before/after, repo checks, or running the app for UI/runtime work); delete temporary repro tests unless they clear the repo's testing bar.
  3. **Open the change request:** Rebase onto the latest default branch and open a ready (non-draft) PR/MR with a concise problem/fix summary, a Verification note, and model/harness attribution.
  4. **Monitor CI and reviews to ready:** Watch checks using the forge CLI (e.g. `gh pr checks --watch`) or harness-native scheduling—never raw `sleep` polling loops. Act only on checks and comments newer than the latest push; verify every bot or reviewer finding against the code before editing; separate real bugs from CI flakes; do not gate on advisory-only bots; prove fixes before pushing; stop and check with the user if review fixes start growing the diff meaningfully. Fetch and check the base branch for drift (`BEHIND`/`DIRTY` or overlapping commits) and rebase + re-verify if needed.
  5. **Stop at the gate:** Confirm live on the forge that the change request is open, up to date with base, mergeable, not draft/`WIP:`, auto-merge is off, required checks are green, and review requests/threads are resolved. Stop watching and hand off.
- **WIP on pushback:** If the change request is open and the user pushes back in any way, immediately mark it draft + prefix title with `WIP:` and confirm auto-merge is off before investigating or editing. Keep draft + `WIP:` until resolved and pushed, then remove `WIP:` and mark ready so checks run before stopping at the gate.
- **Handoff and blockers:** Report link, head commit/change ID, readiness state, proof, review outcome, risks, and explicit confirmation that it is open, unmerged, and whether it is draft/WIP. If blocked, stop watching and ask the user with a recommendation first.

## Verification

- **Unit tests (`tests/council.test.ts` via `bun test`):** Inject `which` and process-runner fakes to test TOML schema validation (valid configs, unknown keys, conflicting `prompt_flag`/`prompt_mode`, empty arrays), unavailable-provider skipping, `--providers` validation, argv/stdin building for all three prompt modes, parallel execution, timeout handling, partial-failure exit codes, `--list`, and `--dry-run`.
- **CLI wrapper tests (`tests/council-cli.test.sh`):** Verify `dot_local/bin/executable_council` under POSIX `sh` with `--help`, `--list`, `--dry-run`, `--prompt-file`, stdin input, and error exit codes using a temporary `COUNCIL_CONFIG` and fake executables on `PATH`.
- **Skill verification:** Apply `writing-skills` TDD checks to both `full-stop/SKILL.md` and `council/SKILL.md` (baseline vs with-skill compliance under key guardrails and failure modes) before finalizing.
