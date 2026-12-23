# One-shot non-interactive prompts for `a`

Allow `a "<prompt>"` to run a non-interactive one-shot AI call (for example `a "dispatch all open tasks"`) using a randomly selected installed harness and model, while keeping interactive sessions with an initial prompt available via `-i` / `--interactive` for callers like `dispatch`.

## Approaches

- **Bare prompt = one-shot, `-i`/`--interactive` = interactive with prompt (chosen):** `a` starts an interactive session, `a "<prompt>"` runs one-shot non-interactively, `a -i "<prompt>"` starts an interactive session seeded with `<prompt>`, and `dispatch` updates Step 5 to call `a -i "<brief prompt>"`. Keeps both everyday human commands shortest.
- **Bare prompt = interactive, `-p`/`--print` = one-shot (rejected):** Preserves existing `a "<prompt>"` behavior and leaves `dispatch` untouched, but requires typing `-p` on every one-shot call.

## Goals, non-goals, anti-goals, and constraints

- **Goals:** One-shot non-interactive execution for `a "<prompt>"` across `agy`, `claude`, and `pi`; explicit interactive-with-prompt via `-i`/`--interactive`; `--dry-run` preview for both modes; update `dispatch` to launch interactive task tabs with `a -i "<brief prompt>"`.
- **Non-goals:** Overriding tool permissions or session persistence on one-shot calls (existing harness settings already allow tool execution so skills like `dispatch` work); reading prompts from stdin; forwarding arbitrary harness flags.
- **Anti-goals:** Starting an interactive TUI on bare `a "<prompt>"`; launching one-shot tabs from `dispatch`; failing interactive `a` because another harness lacks one-shot config.
- **Constraints:** Zero external runtime dependencies in `dot_config/agent-launcher/select.ts`; MUST work in both `bash` and `zsh` on macOS and Linux; MUST remain compatible with `agent-fork` reading `config.toml`; MUST NOT make live LLM calls in automated tests.

## Design

### Configuration (`dot_config/agent-launcher/config.toml`)

Add two optional, mutually exclusive per-harness keys:

- `print_flag` (non-empty string): boolean non-interactive flag passed before `-- <prompt>`. Set `print_flag = "-p"` on `claude` and `pi` (`[..., "-p", "--", prompt]`).
- `print_prompt_flag` (non-empty string): value flag that takes the prompt directly. Set `print_prompt_flag = "-p"` on `agy` (`[..., "-p", prompt]`).

Validation MUST reject setting both `print_flag` and `print_prompt_flag` on the same harness, as well as empty, whitespace-only, or non-string values for either key.

### Selection and CLI behavior (`dot_config/agent-launcher/select.ts`)

- `a` — interactive session, no prompt (`interactive: true`).
- `a "<prompt>"` or `a -- "<prompt>"` — one-shot non-interactive call (`interactive: false`).
- `a -i "<prompt>"`, `a --interactive "<prompt>"`, or `a -i -- "<prompt>"` — interactive session with initial prompt (`interactive: true`).
- `-i` / `--interactive` without a prompt MUST fail with a `UsageError` (exit 2).
- `--dry-run` works with bare `a`, one-shot prompts, and `-i`/`--interactive` prompts in any option order before `--`.
- In one-shot mode, filter eligible harnesses to those on `PATH` that define `print_flag` or `print_prompt_flag`; throw a clear error if none qualify. Interactive mode continues to consider all harnesses on `PATH`.
- `a()` in `dot_bash_aliases` needs no structural change: stderr carries `a: <harness> (<model>)`, stdout carries only the harness response, and the harness exit code propagates directly.

### `dispatch` skill (`dot_agents/packages/exact_coding/exact_skills/dispatch/SKILL.md`)

Update Step 5 to launch each task's interactive agent via `a -i "<brief prompt>"` instead of `a "<brief prompt>"`.

### Verification

- Unit tests in `tests/agent-launcher.test.ts` (`bun test`) covering config validation, CLI parsing, one-shot eligibility filtering, and argv building for both modes.
- Shell tests in `tests/agent-launcher-shell.test.sh` under both `bash` and `zsh` covering one-shot, `-i`/`--interactive`, `--dry-run`, complex prompts, stdout isolation, and error exit codes.
