# One-shot prompts and `-c` continue support for `a`

Allow `a "<prompt>"` to run a non-interactive one-shot AI call (for example `a "dispatch all open tasks"`), keep interactive sessions with an initial prompt available via `-i` / `--interactive` for callers like `dispatch`, and support `a -c` / `a --continue` to resume the last interactive session closed in the current directory using the same harness and model when possible.

## Approaches

### One-shot vs. interactive prompt

- **Bare prompt = one-shot, `-i`/`--interactive` = interactive with prompt (chosen):** `a` starts an interactive session, `a "<prompt>"` runs one-shot non-interactively, `a -i "<prompt>"` starts an interactive session seeded with `<prompt>`, and `dispatch` updates Step 5 to call `a -i "<brief prompt>"`. Keeps both everyday human commands shortest.
- **Bare prompt = interactive, `-p`/`--print` = one-shot (rejected):** Preserves existing `a "<prompt>"` behavior and leaves `dispatch` untouched, but requires typing `-p` on every one-shot call.

### Remembering the harness and model for `a -c`

- **Per-directory atomic state files recorded by `a` (chosen):** When `a` launches an interactive session (`a`, `a -i "<prompt>"`, `a -c`, or `a -c -i "<prompt>"`), atomically write `{ cwd, harness, model, effort?, updatedAt }` to `$XDG_STATE_HOME/agent-launcher/sessions/<sha256-of-cwd>.json` (default `~/.local/state/agent-launcher/sessions/`, overridable via `AGENT_LAUNCHER_STATE_DIR`). Per-directory files avoid write races when `dispatch` opens multiple worktrees simultaneously and avoid coupling to private CLI internals.
- **Inspect native harness session stores as a fallback (rejected):** Probing `~/.claude/projects/`, `~/.pi/agent/sessions/`, and `agy`'s internal SQLite/protobuf store is brittle and cannot reliably recover the exact harness, model, and effort across arbitrary harnesses.

## Goals, non-goals, anti-goals, and constraints

- **Goals:** One-shot non-interactive execution for `a "<prompt>"` across `agy`, `claude`, and `pi`; explicit interactive-with-prompt via `-i`/`--interactive`; session continuation via `-c`/`--continue` reusing the recorded harness and model/effort for the canonical working directory; `--dry-run` preview for all modes; update `dispatch` to launch interactive task tabs with `a -i "<brief prompt>"`.
- **Non-goals:** Inspecting native CLI session databases for sessions not started via `a`; overriding tool permissions or session persistence on one-shot calls (existing harness settings already allow tool execution so skills like `dispatch` work); reading prompts from stdin; forwarding arbitrary harness flags.
- **Anti-goals:** Starting an interactive TUI on bare `a "<prompt>"`; launching one-shot tabs from `dispatch`; guessing a random harness when `a -c` has no record for the current directory; letting one-shot `a "<prompt>"` or `--dry-run` overwrite the interactive session record for `a -c`; failing interactive `a` because another harness lacks one-shot or continue config.
- **Constraints:** Zero external runtime dependencies in `dot_config/agent-launcher/select.ts`; MUST work in both `bash` and `zsh` on macOS and Linux; MUST remain compatible with `agent-fork` reading `config.toml`; MUST NOT make live LLM calls in automated tests.

## Design

### Configuration (`dot_config/agent-launcher/config.toml`)

Add three optional per-harness keys:

- `print_flag` (non-empty string): boolean non-interactive flag passed before `-- <prompt>`. Set `print_flag = "-p"` on `claude` and `pi` (`[..., "-p", "--", prompt]`).
- `print_prompt_flag` (non-empty string): value flag that takes the prompt directly. Set `print_prompt_flag = "-p"` on `agy` (`[..., "-p", prompt]`).
- `continue_flag` (non-empty string): flag passed to resume the most recent conversation for the current directory. Set `continue_flag = "-c"` on `agy`, `claude`, and `pi`.

Validation MUST reject setting both `print_flag` and `print_prompt_flag` on the same harness, as well as empty, whitespace-only, or non-string values for any of the three keys.

### Selection, state, and CLI behavior (`dot_config/agent-launcher/select.ts`)

- `a` — interactive session, no prompt (`interactive: true, continueSession: false`).
- `a "<prompt>"` or `a -- "<prompt>"` — one-shot non-interactive call (`interactive: false, continueSession: false`).
- `a -i "<prompt>"`, `a --interactive "<prompt>"`, or `a -i -- "<prompt>"` — interactive session with initial prompt (`interactive: true, continueSession: false`).
- `a -c` / `a --continue` — continue the last interactive session recorded for the canonical working directory, reusing the same harness and model/effort (if that model is still listed under the harness in `config.toml`; otherwise picking uniformly from the harness's configured models so retired models never break `a -c`).
- `-c` composes with prompts and `--dry-run`: `a -c "<prompt>"` continues one-shot; `a -c -i "<prompt>"` continues interactively with an initial prompt; `a --dry-run -c` previews without launching or writing state.
- `-i` / `--interactive` without a prompt (including `a -c -i` and `a --dry-run -i`) MUST fail with a `UsageError` (exit 2).
- In non-continue one-shot mode, filter eligible harnesses to those on `PATH` that define `print_flag` or `print_prompt_flag`; throw a clear error if none qualify. Interactive non-continue mode continues to consider all harnesses on `PATH`.
- In continue mode, fail clearly (exit 1) if no session is recorded for the canonical working directory, if the recorded harness is no longer configured, not on `PATH`, lacks `continue_flag`, or (for one-shot continue) lacks one-shot flags. Never silently switch to a different harness.
- Session recording writes atomically (temp file + rename) to `<stateDir>/<sha256(canonicalCwd)>.json` only on `mode === "launch" && interactive === true`. One-shot launches and `--dry-run` MUST NOT modify the stored record.
- `a()` in `dot_bash_aliases` needs no structural change: stderr carries `a: <harness> (<model>)`, stdout carries only the harness response, and the harness exit code propagates directly.

### `dispatch` skill (`dot_agents/packages/exact_coding/exact_skills/dispatch/SKILL.md`)

Update Step 5 to launch each task's interactive agent via `a -i "<brief prompt>"` instead of `a "<brief prompt>"`.

### Verification

- Unit tests in `tests/agent-launcher.test.ts` (`bun test`) covering config validation, CLI parsing, one-shot eligibility filtering, session store atomic read/write, `-c` selection and fallback/error paths, and argv building across all modes.
- Shell tests in `tests/agent-launcher-shell.test.sh` under both `bash` and `zsh` covering one-shot, `-i`/`--interactive`, `-c`/`--continue` persistence and isolation across directories/symlinks, `--dry-run`, complex prompts, stdout isolation, and error exit codes.
