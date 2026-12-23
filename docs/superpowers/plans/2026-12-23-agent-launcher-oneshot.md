# Agent Launcher One-Shot Prompts & `-c` Continue Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `a "<prompt>"` execute a non-interactive one-shot AI call across configured harnesses (`agy`, `claude`, `pi`), expose `-i`/`--interactive` for interactive sessions with an initial prompt, add `-c`/`--continue` to resume the last interactive session for the current directory with the same harness and model, and update `dispatch` to launch task tabs with `a -i "<brief prompt>"`.

**Architecture:** Extend `dot_config/agent-launcher/config.toml` and `select.ts` with mutually exclusive `print_flag` / `print_prompt_flag` and optional `continue_flag`, plus per-canonical-cwd atomic JSON session records under `$XDG_STATE_HOME/agent-launcher/sessions/` (overridable via `AGENT_LAUNCHER_STATE_DIR`). `a()` in `dot_bash_aliases` already forwards argv, isolates stdout from stderr, and propagates exit codes, so it requires no changes.

**Tech Stack:** Bun (built-in `Bun.TOML.parse` and `bun:test`), TypeScript (`node:crypto`, `node:fs`), Bash/Zsh, chezmoi.

**Spec:** [agent-launcher one-shot and continue design](../specs/2026-12-23-agent-launcher-oneshot-design.md)

## Global Constraints

- Zero external runtime dependencies in `dot_config/agent-launcher/select.ts`.
- MUST work in both `bash` and `zsh` on macOS and Linux.
- MUST keep `dot_config/agent-launcher/config.toml` compatible with `dot_local/bin/executable_agent-fork`.
- MUST NOT make live LLM calls in automated tests; use injected fakes and fake executables on `PATH`.
- Do not override default tool permissions or session persistence flags on one-shot runs.

## Review Focus

- `a -- "-i"` or `a -- "-c"` MUST pass the leading-dash token as a one-shot prompt (`-p -c` for `agy`, `-p -- -c` for `claude`/`pi`), never as `-i` or `-c`.
- `a -i`, `a --interactive`, `a -c -i`, and `a --dry-run -i` without a prompt MUST fail with `UsageError` (exit 2) without launching any harness or writing session state.
- One-shot `a "<prompt>"` and `--dry-run` MUST NOT overwrite the directory's recorded interactive session, while interactive `a` and `a -i "<prompt>"` MUST record it by canonical path (resolving symlinks) so `a -c` resumes the exact same harness and model/effort (or falls back to a configured model for that same harness if the recorded model was removed from `config.toml`).
- `a -c` in a directory with no recorded session, or whose recorded harness is removed/uninstalled/missing `continue_flag`, MUST fail clearly (exit 1) without switching to another harness.
- In both `bash` and `zsh`, `a "<prompt>"` MUST keep stdout free of the `a: <harness> (<model>)` stderr notice and preserve `pi()` OSC 52 wrapping without leaking `PI_CLIPBOARD_OSC52`.

---

### Task 1: Add one-shot print mode, `-i`/`--interactive`, and `-c`/`--continue` to `agent-launcher`

**Files:**
- Modify: `dot_config/agent-launcher/select.ts`
- Modify: `dot_config/agent-launcher/config.toml`
- Test: `tests/agent-launcher.test.ts`
- Test: `tests/agent-launcher-shell.test.sh`

**Interfaces:**
- Produces in `dot_config/agent-launcher/select.ts`:
  - `HarnessConfig` gains optional `printFlag?: string`, `printPromptFlag?: string`, `continueFlag?: string`.
  - `ParsedArgs`: `{ mode: "launch" | "dry-run" | "help"; interactive?: boolean; continueSession?: boolean; prompt?: string }`.
  - `SessionRecord`: `{ cwd: string; harness: string; model: string; effort?: string; updatedAt: string }`.
  - `SessionStore`: `{ read: (canonicalCwd: string) => SessionRecord | undefined; write: (record: SessionRecord) => void }`.
  - `SelectOptions`: `{ interactive?: boolean; continueSession?: boolean }`.
  - `SelectorDeps` gains optional `sessionStore?: SessionStore`.
  - `resolveStateDir(env: Record<string, string | undefined>, homeDir: string): string`
  - `createFileSessionStore(stateDir: string): SessionStore`
  - `shouldRecordSession(parsed: ParsedArgs): boolean`
  - `selectAgent(harnesses: HarnessConfig[], prompt: string | undefined, deps: SelectorDeps, options?: SelectOptions): Selection`
- Consumes: `dot_bash_aliases` `a()` function (unchanged).

- [ ] **Step 1: Write failing unit tests in `tests/agent-launcher.test.ts`**

Update existing prompt tests for the new default (bare prompt = one-shot, `-i` = interactive) and add assertions covering:
- `parseConfig` parses `print_prompt_flag = "-p"`, `print_flag = "-p"`, and `continue_flag = "-c"` in inline TOML and in the checked-in `dot_config/agent-launcher/config.toml`.
- `parseConfig` rejects setting both `print_flag` and `print_prompt_flag`, and rejects empty/whitespace/non-string values for `print_flag`, `print_prompt_flag`, and `continue_flag`.
- `parseCliArgs`:
  - `[]` -> `{ mode: "launch", interactive: true, continueSession: false, prompt: undefined }`
  - `["dispatch all open tasks"]` -> `{ mode: "launch", interactive: false, continueSession: false, prompt: "dispatch all open tasks" }`
  - `["-i", "read brief"]` / `["--interactive", "read brief"]` -> `{ mode: "launch", interactive: true, continueSession: false, prompt: "read brief" }`
  - `["-c"]` / `["--continue"]` -> `{ mode: "launch", interactive: true, continueSession: true, prompt: undefined }`
  - `["-c", "keep going"]` -> `{ mode: "launch", interactive: false, continueSession: true, prompt: "keep going" }`
  - `["-c", "-i", "keep going"]` / `["-i", "-c", "keep going"]` -> `{ mode: "launch", interactive: true, continueSession: true, prompt: "keep going" }`
  - `["--dry-run", "-c"]` -> `{ mode: "dry-run", interactive: true, continueSession: true, prompt: undefined }`
  - `["--dry-run", "-i", "hello"]` / `["-i", "--dry-run", "hello"]` -> `{ mode: "dry-run", interactive: true, continueSession: false, prompt: "hello" }`
  - `["--", "-i"]` and `["--", "-c"]` -> one-shot with `interactive: false, continueSession: false` and literal prompt `"-i"` / `"-c"`.
  - `["-i"]`, `["--interactive"]`, `["-c", "-i"]`, and `["--dry-run", "-i"]` throw `UsageError` matching `/interactive.*prompt/i`.
- `selectAgent` one-shot & interactive:
  - One-shot emits `["agy", "--model", ..., "-p", prompt]` for `printPromptFlag` and `["claude", "--model", ..., "-p", "--", prompt]` for `printFlag` (including leading-dash prompts and `trustedWorkspaces` `--settings`).
  - Interactive (`{ interactive: true }`) emits `["agy", "--model", ..., "-i", prompt]` and `["claude", "--model", ..., "--", prompt]`.
  - One-shot skips installed harnesses missing both `printFlag` and `printPromptFlag`, selects uniformly among print-capable installed harnesses, and throws `/one-shot/i` when none support one-shot; interactive mode still selects them.
- `selectAgent` continue (`{ continueSession: true }`):
  - Reuses the exact recorded harness, model, and effort for canonical `cwd` (including symlinked `cwd`) and appends `continueFlag` (`-c`), composing cleanly with no prompt, one-shot prompt, and `-i` interactive prompt.
  - Falls back to a configured model for the same recorded harness when the recorded model is no longer in `harness.models`.
  - Throws clearly when no session is recorded for `cwd`, when the recorded harness is removed from config, missing from `PATH`, lacks `continueFlag`, or (for one-shot continue) lacks print flags.
- `shouldRecordSession`, `resolveStateDir`, and `createFileSessionStore`:
  - `shouldRecordSession` returns `true` for interactive `launch` (`a`, `a -i`, `a -c`, `a -c -i`) and `false` for one-shot `launch`, `dry-run`, and `help`.
  - `resolveStateDir` prefers `AGENT_LAUNCHER_STATE_DIR`, then `XDG_STATE_HOME/agent-launcher/sessions`, then `<home>/.local/state/agent-launcher/sessions`.
  - `createFileSessionStore` atomically writes and reads records per canonical `cwd` without colliding across distinct directories, returns `undefined` for unknown directories, and throws on corrupt JSON.

- [ ] **Step 2: Run unit tests to verify they fail**

Run: `bun test tests/agent-launcher.test.ts`
Expected: FAIL on missing exports/fields (`printFlag`, `printPromptFlag`, `continueFlag`, `resolveStateDir`, `createFileSessionStore`, `shouldRecordSession`, `-i`/`-c` parsing, one-shot/continue selection).

- [ ] **Step 3: Implement one-shot, `-i`/`--interactive`, and `-c`/`--continue` in `select.ts` and `config.toml`**

In `dot_config/agent-launcher/config.toml`:
- Add `print_prompt_flag = "-p"` and `continue_flag = "-c"` to `[harnesses.agy]`.
- Add `print_flag = "-p"` and `continue_flag = "-c"` to `[harnesses.claude]` and `[harnesses.pi]`.

In `dot_config/agent-launcher/select.ts`:
- Add `"print_flag"`, `"print_prompt_flag"`, and `"continue_flag"` to `ALLOWED_HARNESS_KEYS`, validate each with `requireNonEmptyString` when present, and reject setting both `print_flag` and `print_prompt_flag`.
- Update `USAGE_TEXT` to document `Usage: a [--dry-run] [-c|--continue] [-i|--interactive] [--] [prompt]` and `AGENT_LAUNCHER_STATE_DIR`.
- Update `parseCliArgs` to parse `-i`/`--interactive` and `-c`/`--continue` and reject `-i`/`--interactive` without a prompt with `UsageError("-i/--interactive requires a prompt argument")`.
- Implement `resolveStateDir`, `createFileSessionStore` (SHA-256 filename + temp-file rename atomic write), and `shouldRecordSession`.
- Update `selectAgent` to handle `isOneShot` and `continueSession` per spec, keeping `selectAgent` side-effect-free.
- In `import.meta.main`, pass `sessionStore` to `selectAgent` and call `sessionStore.write(...)` with the canonical `cwd` only when `shouldRecordSession(parsed)` is `true`.

- [ ] **Step 4: Run unit tests to verify they pass**

Run: `bun test tests/agent-launcher.test.ts`
Expected: PASS.

- [ ] **Step 5: Update and extend shell tests in `tests/agent-launcher-shell.test.sh`**

Update fixtures with `print_prompt_flag = "-p"` / `print_flag = "-p"` and `continue_flag = "-c"`, isolate `AGENT_LAUNCHER_STATE_DIR` inside `$tmp_dir/state`, and verify:
- `a "dispatch all open tasks"` and `a -- "-c"` run one-shot (`-p <prompt>` / `-p -- <prompt>`), print notice only to stderr, keep stdout clean, and do NOT create or overwrite the directory's session record.
- `a -i -- "$prompt"` and `a --interactive "$prompt"` run interactive (`-i <prompt>` / `-- <prompt>`), and record the session for the canonical working directory.
- `a` in a directory records the harness and model; `a -c` (including from a symlink pointing to that directory) reuses that exact harness and model with `-c`; `a -c "follow up"` and `a -c -i "follow up"` compose `-c` with one-shot and interactive prompts; `a --dry-run -c` previews without launching or altering state; `a -c` in an unrecorded directory exits `1` without launching.
- `a -i`, `a --interactive`, and `a -c -i` exit `2` with `-i/--interactive requires a prompt argument` without launching.
- `a` with `pi` in one-shot mode preserves `PI_CLIPBOARD_OSC52=1` under `REX_SESSION` without leaking to the parent shell.

- [ ] **Step 6: Run shell and Python compatibility tests**

Run: `bash tests/agent-launcher-shell.test.sh && zsh tests/agent-launcher-shell.test.sh && python3 tests/agent-fork.test.py`
Expected: All PASS.

- [ ] **Step 7: Commit**

```bash
git add dot_config/agent-launcher/select.ts dot_config/agent-launcher/config.toml tests/agent-launcher.test.ts tests/agent-launcher-shell.test.sh
git commit -m "feat(agent-launcher): support one-shot prompts, -i interactive, and -c continue"
```

---

### Task 2: Update `dispatch` skill to launch interactive tabs via `a -i`

**Files:**
- Modify: `dot_agents/packages/exact_coding/exact_skills/dispatch/SKILL.md`

**Interfaces:**
- Consumes: `a -i "<brief prompt>"` from Task 1.

- [ ] **Step 1: Update Step 5 in `dot_agents/packages/exact_coding/exact_skills/dispatch/SKILL.md`**

Change `a "<brief prompt>"` in Step 5 to `a -i "<brief prompt>"` so dispatched task tabs explicitly open interactive sessions seeded with each task's brief.

- [ ] **Step 2: Verify no stale interactive `a "<prompt>"` references remain and run full test suite**

Run:
```bash
rg -n '\ba\s+["'\'']' dot_agents/
bun test tests/*.test.ts
for test_file in tests/*.test.sh; do bash "$test_file"; done
zsh tests/agent-launcher-shell.test.sh
python3 tests/agent-fork.test.py
git diff --check
```
Expected: `rg` finds no bare `a "..."` interactive invocations; all tests pass; `git diff --check` is clean.

- [ ] **Step 3: Preview and apply managed files via chezmoi and run `--dry-run` QA**

Run:
```bash
chezmoi diff -- ~/.config/agent-launcher ~/.agents/packages/coding/skills/dispatch/SKILL.md
```
Confirm only the expected diffs appear, then apply those targets and verify in a fresh shell (without making live LLM calls):
- `a --dry-run` (interactive, no prompt)
- `a --dry-run "dispatch all open tasks"` (one-shot `-p`)
- `a --dry-run -i "read brief"` (interactive `-i` / `--`)
- `a --dry-run -c` (clean error in unrecorded directory, or continue preview when recorded via temp `AGENT_LAUNCHER_STATE_DIR`)
- `a --help`

- [ ] **Step 4: Commit**

```bash
git add dot_agents/packages/exact_coding/exact_skills/dispatch/SKILL.md
git commit -m "fix(dispatch): pass -i to a when launching interactive task tabs"
```
