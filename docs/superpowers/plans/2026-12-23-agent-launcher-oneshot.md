# Agent Launcher One-Shot Prompts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `a "<prompt>"` execute a non-interactive one-shot AI call across configured harnesses (`agy`, `claude`, `pi`), expose `-i`/`--interactive` for interactive sessions with an initial prompt, and update `dispatch` to launch task tabs with `a -i "<brief prompt>"`.

**Architecture:** Extend `dot_config/agent-launcher/config.toml` and `select.ts` with mutually exclusive `print_flag` (boolean flag + `-- <prompt>`) and `print_prompt_flag` (value flag taking `<prompt>`) per harness, plus `-i`/`--interactive` CLI parsing. `a()` in `dot_bash_aliases` already forwards argv, isolates stdout from stderr, and propagates exit codes, so it requires no changes.

**Tech Stack:** Bun (built-in `Bun.TOML.parse` and `bun:test`), TypeScript, Bash/Zsh, chezmoi.

**Spec:** [agent-launcher one-shot design](../specs/2026-12-23-agent-launcher-oneshot-design.md)

## Global Constraints

- Zero external runtime dependencies in `dot_config/agent-launcher/select.ts`.
- MUST work in both `bash` and `zsh` on macOS and Linux.
- MUST keep `dot_config/agent-launcher/config.toml` compatible with `dot_local/bin/executable_agent-fork`.
- MUST NOT make live LLM calls in automated tests; use injected fakes and fake executables on `PATH`.
- Do not override default tool permissions or session persistence flags on one-shot runs.

## Review Focus

- `a -- "-i"` or `a -- "-fix"` MUST pass the leading-dash token as a one-shot prompt (`-p -i` for `agy`, `-p -- -i` for `claude`/`pi`), never as the `-i` option.
- `a -i`, `a --interactive`, and `a --dry-run -i` without a prompt MUST fail with `UsageError` (exit 2) without launching any harness.
- In one-shot mode, installed harnesses lacking `print_flag` and `print_prompt_flag` MUST be skipped (while remaining eligible for interactive `a`), and zero print-capable installed harnesses MUST throw a clear error.
- Setting both `print_flag` and `print_prompt_flag`, or blank/non-string values for either, MUST fail config validation.
- In both `bash` and `zsh`, `a "<prompt>"` MUST keep stdout free of the `a: <harness> (<model>)` stderr notice and preserve `pi()` OSC 52 wrapping without leaking `PI_CLIPBOARD_OSC52`.

---

### Task 1: Add one-shot print mode and `-i`/`--interactive` flag to `agent-launcher`

**Files:**
- Modify: `dot_config/agent-launcher/select.ts`
- Modify: `dot_config/agent-launcher/config.toml`
- Test: `tests/agent-launcher.test.ts`
- Test: `tests/agent-launcher-shell.test.sh`

**Interfaces:**
- Produces in `dot_config/agent-launcher/select.ts`:
  - `HarnessConfig` gains optional `printFlag?: string` and `printPromptFlag?: string`.
  - `ParsedArgs` becomes `{ mode: "launch" | "dry-run" | "help"; interactive?: boolean; prompt?: string }`.
  - `export interface SelectOptions { interactive?: boolean }`
  - `selectAgent(harnesses: HarnessConfig[], prompt: string | undefined, deps: SelectorDeps, options?: SelectOptions): Selection`
- Consumes: `dot_bash_aliases` `a()` function (unchanged).

- [ ] **Step 1: Write failing unit tests in `tests/agent-launcher.test.ts`**

Update existing prompt tests for the new default (bare prompt = one-shot, `-i` = interactive) and add assertions covering:
- `parseConfig` parses `print_prompt_flag = "-p"` (on `agy`) and `print_flag = "-p"` (on `claude` and `pi`) in both inline TOML and the checked-in `dot_config/agent-launcher/config.toml`.
- `parseConfig` rejects setting both `print_flag` and `print_prompt_flag` on the same harness, and rejects empty/whitespace/non-string values for either key.
- `parseCliArgs`:
  - `[]` -> `{ mode: "launch", interactive: true, prompt: undefined }`
  - `["dispatch all open tasks"]` -> `{ mode: "launch", interactive: false, prompt: "dispatch all open tasks" }`
  - `["-i", "read brief"]` and `["--interactive", "read brief"]` -> `{ mode: "launch", interactive: true, prompt: "read brief" }`
  - `["--dry-run"]` -> `{ mode: "dry-run", interactive: true, prompt: undefined }`
  - `["--dry-run", "hello"]` -> `{ mode: "dry-run", interactive: false, prompt: "hello" }`
  - `["--dry-run", "-i", "hello"]` and `["-i", "--dry-run", "hello"]` -> `{ mode: "dry-run", interactive: true, prompt: "hello" }`
  - `["--", "-i"]` -> `{ mode: "launch", interactive: false, prompt: "-i" }`
  - `["-i", "--", "-leading-dash\nline 2"]` -> `{ mode: "launch", interactive: true, prompt: "-leading-dash\nline 2" }`
  - `["-i"]`, `["--interactive"]`, and `["--dry-run", "-i"]` throw `UsageError` matching `/interactive.*prompt/i`.
- `selectAgent`:
  - One-shot (`options` omitted or `{ interactive: false }`) emits `["agy", "--model", ..., "-p", prompt]` for `printPromptFlag` and `["claude", "--model", ..., "-p", "--", prompt]` for `printFlag` (including leading-dash prompts and `trustedWorkspaces` `--settings`).
  - Interactive (`{ interactive: true }`) emits `["agy", "--model", ..., "-i", prompt]` and `["claude", "--model", ..., "--", prompt]`.
  - One-shot skips installed harnesses missing both `printFlag` and `printPromptFlag`, selects uniformly among print-capable installed harnesses, and throws `/one-shot/i` when none support one-shot; interactive mode still selects them.

- [ ] **Step 2: Run unit tests to verify they fail**

Run: `bun test tests/agent-launcher.test.ts`
Expected: FAIL on the new config keys, CLI `-i` handling, and one-shot argv assertions.

- [ ] **Step 3: Implement one-shot and `-i`/`--interactive` support in `select.ts` and `config.toml`**

In `dot_config/agent-launcher/config.toml`:
- Add `print_prompt_flag = "-p"` to `[harnesses.agy]`.
- Add `print_flag = "-p"` to `[harnesses.claude]` and `[harnesses.pi]`.

In `dot_config/agent-launcher/select.ts`:
- Add `"print_flag"` and `"print_prompt_flag"` to `ALLOWED_HARNESS_KEYS`, parse both with `requireNonEmptyString` when defined, and throw if both are set on the same harness.
- Update `USAGE_TEXT` to document `Usage: a [--dry-run] [-i|--interactive] [--] [prompt]`, noting that bare prompts run one-shot non-interactively and `-i, --interactive` starts an interactive session with an initial prompt.
- Update `parseCliArgs(args: string[]): ParsedArgs` to recognize `-i` and `--interactive`, throw `UsageError("-i/--interactive requires a prompt argument")` when set with no prompt, and set `interactive: prompt === undefined ? true : interactiveFlag`.
- Update `selectAgent(harnesses, prompt, deps, options?)` to treat `isOneShot = prompt !== undefined && !(options?.interactive ?? false)`. In one-shot mode, filter installed harnesses to those with `printFlag` or `printPromptFlag` (throwing `no configured agent harnesses on PATH support one-shot prompts (checked: ...)` if none match) and append `[printPromptFlag, prompt]` or `[printFlag, "--", prompt]`.
- Pass `{ interactive: parsed.interactive }` from the `import.meta.main` entrypoint.

- [ ] **Step 4: Run unit tests to verify they pass**

Run: `bun test tests/agent-launcher.test.ts`
Expected: PASS.

- [ ] **Step 5: Update and extend shell tests in `tests/agent-launcher-shell.test.sh`**

Update `agy.toml`, `claude.toml`, and `pi.toml` fixtures with `print_prompt_flag = "-p"` / `print_flag = "-p"`, and verify in shell tests:
- `a "dispatch all open tasks"` and `a -- "-i"` invoke one-shot args (`-p <prompt>` for `agy`, `-p -- <prompt>` for `claude` and `pi`), write `a: <harness> (<model>)` only to stderr, and keep stdout clean.
- `a -i -- "$prompt"` and `a --interactive "$prompt"` invoke interactive args (`-i <prompt>` for `agy`, `-- <prompt>` for `claude`).
- `a --dry-run "read brief"` previews `-p 'read brief'`, and `a --dry-run -i "read brief"` previews `-i 'read brief'`, without invoking any harness.
- `a -i` and `a --interactive` exit `2` with stderr containing `-i/--interactive requires a prompt argument` without invoking any harness.
- `a` with `pi` in one-shot mode still preserves `PI_CLIPBOARD_OSC52=1` under `REX_SESSION` without leaking to the parent shell.

- [ ] **Step 6: Run shell and Python compatibility tests**

Run: `bash tests/agent-launcher-shell.test.sh && zsh tests/agent-launcher-shell.test.sh && python3 tests/agent-fork.test.py`
Expected: All PASS.

- [ ] **Step 7: Commit**

```bash
git add dot_config/agent-launcher/select.ts dot_config/agent-launcher/config.toml tests/agent-launcher.test.ts tests/agent-launcher-shell.test.sh
git commit -m "feat(agent-launcher): run bare prompts one-shot and add -i for interactive"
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
- `a --help`

- [ ] **Step 4: Commit**

```bash
git add dot_agents/packages/exact_coding/exact_skills/dispatch/SKILL.md
git commit -m "fix(dispatch): pass -i to a when launching interactive task tabs"
```
