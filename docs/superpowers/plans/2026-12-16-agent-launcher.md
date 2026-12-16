# Random Agent Launcher (`a`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the `a` shell function and its zero-dependency Bun/TypeScript TOML selector for uniform harness-first random agent launching, and wire the `dispatch` skill to use `a`.

**Architecture:** A standalone TypeScript module (`dot_config/agent-launcher/select.ts`) parses `~/.config/agent-launcher/config.toml` with built-in `Bun.TOML.parse()`, filters to harnesses installed on `PATH`, selects a harness and model uniformly, prints a stderr launch notice, and writes NUL-delimited argv tokens to a temp file specified by `AGENT_LAUNCHER_ARGV_FILE`. The `a()` shell function in `dot_bash_aliases` reads that argv array, deletes the temp file, and invokes `"${cmd[@]}"` in the current shell so existing wrappers like `pi()` still apply.

**Tech Stack:** Bun (built-in `Bun.TOML.parse`, `Bun.which`, `bun:test`), TypeScript, Bash/Zsh (`dot_bash_aliases`), chezmoi.

**Spec:** `docs/superpowers/specs/2026-12-16-agent-launcher-design.md`

## Global Constraints

- MUST work in both `bash` and `zsh` (via `dot_bash_aliases` / `dot_zsh_aliases`), on macOS and Linux.
- MUST NOT require `bun install` external dependencies (zero third-party packages).
- MUST NOT integrate with CodexBar or quota backends.
- MUST filter out configured harnesses missing from `PATH` without failing while at least one configured harness is available, and MUST exit non-zero with a clear stderr error when zero harnesses are available or config/flags are invalid.
- All unit tests MUST be deterministic with injected RNG and executable lookup fakes (no sampling).

## Review Focus

1. **Prompt containing dashes, quotes, spaces, and newlines (`a -- "-fix\nline 2"`):** MUST arrive verbatim as a single argument to the selected harness without flag misparsing, word splitting, or newline stripping.
2. **Invalid or missing TOML config and missing executables:** malformed TOML, missing `command`, empty/non-string `models`, or zero configured harnesses on `PATH` MUST exit non-zero with a clear stderr message naming the problem and launch nothing.
3. **Empty prompt (`a ""`) and extra positional arguments (`a one two`):** MUST be rejected with a non-zero exit status and usage error rather than passing an empty `-i ""` or dropping arguments.
4. **`pi` selected inside Rex/Herdr (`HERDR_ENV=1` or `REX_SESSION`):** `a()` MUST invoke `pi` as a shell command so `dot_bash_aliases`'s `pi()` wrapper sets `PI_CLIPBOARD_OSC52=1` without leaking it to the parent shell.
5. **Harness-first uniformity and boundary RNG values (`0`, `0.9999999`, `1`):** a harness with 3 models MUST NOT outweigh a harness with 1 model, and boundary RNG outputs MUST NOT produce out-of-bounds indices.

---

### Task 1: TOML Selector Module & Starter Config

**Files:**
- Create: `dot_config/agent-launcher/select.ts`
- Create: `dot_config/agent-launcher/config.toml`
- Create: `tests/agent-launcher.test.ts`

**Interfaces:**
- Consumes: none.
- Produces (`dot_config/agent-launcher/select.ts`):
  - `HarnessConfig`: `{ name: string; command: string; modelFlag: string; promptFlag?: string; models: string[] }`
  - `Selection`: `{ harness: HarnessConfig; model: string; argv: string[] }`
  - `ParsedArgs`: `{ mode: "launch" | "dry-run" | "help"; prompt?: string }`
  - `SelectorDeps`: `{ which: (command: string) => string | null; rng: () => number }`
  - `parseConfig(tomlSource: string): HarnessConfig[]`
  - `parseCliArgs(args: string[]): ParsedArgs`
  - `selectAgent(harnesses: HarnessConfig[], prompt: string | undefined, deps: SelectorDeps): Selection`
  - `formatLaunchNotice(selection: Selection): string`
  - `formatDryRun(selection: Selection): string`
  - `resolveConfigPath(env: Record<string, string | undefined>, homeDir: string): string`
  - `encodeArgv(argv: string[]): string`
  - CLI entrypoint (`import.meta.main`): honors `AGENT_LAUNCHER_CONFIG` and `AGENT_LAUNCHER_ARGV_FILE`; writes help/dry-run to stdout, launch notice (`a: <harness> (<model>)`) and errors to stderr, and NUL-delimited argv to `AGENT_LAUNCHER_ARGV_FILE` (or stdout when unset).

- [ ] **Step 1: Write failing unit tests in `tests/agent-launcher.test.ts`**

Create `tests/agent-launcher.test.ts` covering:
- `parseConfig`:
  - parses valid multi-harness TOML, defaulting omitted `model_flag` to `"--model"` and leaving omitted `prompt_flag` as `undefined`
  - parses the checked-in `dot_config/agent-launcher/config.toml` with `agy`, `claude`, and `pi`
  - throws on malformed TOML, missing `[harnesses]` table, empty `[harnesses]`, missing/empty `command`, empty `models`, non-string/empty model entry, and empty `model_flag`
- `parseCliArgs`:
  - `[]` -> `{ mode: "launch", prompt: undefined }`
  - `["hello world"]` -> `{ mode: "launch", prompt: "hello world" }`
  - `["--dry-run"]` -> `{ mode: "dry-run", prompt: undefined }`
  - `["--dry-run", "hello"]` -> `{ mode: "dry-run", prompt: "hello" }`
  - `["-h"]` and `["--help"]` -> `{ mode: "help" }`
  - `["--", "-leading-dash\nline 2"]` -> `{ mode: "launch", prompt: "-leading-dash\nline 2" }`
  - throws on unknown flag (`["--bogus"]`), empty/whitespace prompt (`[""]`, `["   "]`), and more than one positional prompt (`["one", "two"]`)
- `selectAgent`:
  - skips harnesses whose `command` is not found by `deps.which`
  - throws when zero configured harnesses are found on `PATH`
  - picks harness first uniformly, then model uniformly (harness with 1 model and harness with 3 models each win half the `[0, 1)` interval; boundary RNG values `0`, `0.9999999`, and `1` stay in bounds)
  - builds `[command, modelFlag, model]` when prompt is omitted
  - builds `[command, modelFlag, model, promptFlag, prompt]` when `promptFlag` is set (e.g., `agy -i <prompt>`)
  - builds `[command, modelFlag, model, prompt]` when `promptFlag` is omitted (e.g., `claude <prompt>`)
- `formatLaunchNotice`, `formatDryRun`, `resolveConfigPath`, `encodeArgv`:
  - `formatLaunchNotice` returns `a: agy (gemini-4-neon-high)`
  - `formatDryRun` includes harness name, model, and shell-quoted command
  - `resolveConfigPath` prefers `AGENT_LAUNCHER_CONFIG`, then `XDG_CONFIG_HOME`, then `~/.config/agent-launcher/config.toml`
  - `encodeArgv` joins tokens with trailing `\0` preserving spaces and newlines

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/agent-launcher.test.ts`
Expected: FAIL (cannot import `../dot_config/agent-launcher/select`).

- [ ] **Step 3: Create `dot_config/agent-launcher/config.toml` and implement `dot_config/agent-launcher/select.ts`**

Create `dot_config/agent-launcher/config.toml` with the starter harnesses from the spec (`agy`, `claude`, `pi`).
Implement `dot_config/agent-launcher/select.ts` exporting all functions in the Interfaces block plus the `import.meta.main` CLI entrypoint using `Bun.TOML.parse`, `Bun.which`, `node:fs`, `node:os`, `node:path`. Use exit code `2` for CLI argument errors and `1` for config/runtime errors.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/agent-launcher.test.ts`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit Task 1**

```bash
git add -- dot_config/agent-launcher/select.ts dot_config/agent-launcher/config.toml tests/agent-launcher.test.ts
git commit -m "feat(agent-launcher): add TOML selector and starter config"
```

---

### Task 2: Shell Function `a()` in `dot_bash_aliases`

**Files:**
- Modify: `dot_bash_aliases`
- Create: `tests/agent-launcher-shell.test.sh`

**Interfaces:**
- Consumes: `dot_config/agent-launcher/select.ts` via `${XDG_CONFIG_HOME:-$HOME/.config}/agent-launcher/select.ts` with `AGENT_LAUNCHER_ARGV_FILE`.
- Produces: `a()` shell function in `dot_bash_aliases` (available in both `bash` and `zsh`).

- [ ] **Step 1: Write failing shell tests in `tests/agent-launcher-shell.test.sh`**

Create `tests/agent-launcher-shell.test.sh` (runnable under both `bash` and `zsh`) with fake executables in a temp `PATH` and temp TOML configs via `AGENT_LAUNCHER_CONFIG` (with `XDG_CONFIG_HOME="$repo_dir/dot_config"`), testing:
- `a` launches the only available configured harness with its `--model`, prints `a: <harness> (<model>)` on stderr, and propagates the harness's exit code
- `a` with a prompt containing spaces, quotes, newlines, and leading dash (`a -- "-fix 'this'\nline 2"`) delivers the exact prompt verbatim to a harness with `prompt_flag = "-i"` and to one without `prompt_flag`
- `a --dry-run` and `a --help` print to stdout, exit 0, and do NOT invoke any harness
- `a` selecting `pi` inside `REX_SESSION=session:test` invokes the `pi()` shell wrapper so `PI_CLIPBOARD_OSC52=1` is set on the child without leaking to the parent shell
- `a` fails non-zero without launching anything on unknown flags, extra positional args, empty prompt, missing config, or zero available harnesses

- [ ] **Step 2: Run shell test to verify it fails**

Run: `bash tests/agent-launcher-shell.test.sh`
Expected: FAIL (`a` shell function is missing).

- [ ] **Step 3: Implement `a()` in `dot_bash_aliases`**

Add `a()` under `# Agent harnesses` in `dot_bash_aliases`:
- Locate `"${XDG_CONFIG_HOME:-$HOME/.config}/agent-launcher/select.ts"`.
- Verify `bun` is on `PATH` and selector file exists.
- Create temp file via `mktemp`, run `AGENT_LAUNCHER_ARGV_FILE="$argv_file" bun --no-install "$selector" "$@"`, capture exit code in `exit_code` (never `status`, which is read-only in zsh), clean up `$argv_file` on failure and return `$exit_code`.
- Read NUL-delimited tokens into `local -a cmd` via `while IFS= read -r -d '' token; do cmd+=("$token"); done < "$argv_file"`, delete `$argv_file` immediately, return `0` if `${#cmd[@]}` is `0`, otherwise invoke `"${cmd[@]}"`.

- [ ] **Step 4: Run shell test under both `bash` and `zsh`**

Run: `bash tests/agent-launcher-shell.test.sh && zsh tests/agent-launcher-shell.test.sh`
Expected: PASS in both shells.

- [ ] **Step 5: Commit Task 2**

```bash
git add -- dot_bash_aliases tests/agent-launcher-shell.test.sh
git commit -m "feat(shell): add a() function for random agent launching"
```

---

### Task 3: Update `dispatch` Skill

**Files:**
- Modify: `dot_agents/packages/exact_coding/exact_skills/dispatch/SKILL.md`

**Interfaces:**
- Consumes: `a` shell function and `~/.config/agent-launcher/config.toml` from Tasks 1–2.
- Produces: updated `dispatch` skill instructions in Step 4 and Step 5.

- [ ] **Step 1: Update `dot_agents/packages/exact_coding/exact_skills/dispatch/SKILL.md`**

Update Step 4 so that unless the user names a specific CLI, each terminal session launches the interactive agent via `a "<brief prompt>"` (which picks an available harness and model uniformly at random from `~/.config/agent-launcher/config.toml` and prints `a: <harness> (<model>)` on startup). Keep the login-shell fallback when the agent exits. Update Step 5 to note that the captured startup notice identifies the selected CLI and model for the report table.

- [ ] **Step 2: Review diff and verify markdown structure**

Run: `git diff -- dot_agents/packages/exact_coding/exact_skills/dispatch/SKILL.md`
Expected: clean, focused change to Steps 4–5 referencing `a` and `~/.config/agent-launcher/config.toml`.

- [ ] **Step 3: Commit Task 3**

```bash
git add -- dot_agents/packages/exact_coding/exact_skills/dispatch/SKILL.md
git commit -m "docs(dispatch): launch dispatched agents via a"
```

---

## Final Verification

Run the full repository test suite plus `zsh` verification:

```bash
for test_file in tests/*.test.sh; do bash "$test_file"; done
zsh tests/agent-launcher-shell.test.sh
bun test tests/*.test.ts
```

Expected: every shell test and TypeScript test passes with 0 failures.
