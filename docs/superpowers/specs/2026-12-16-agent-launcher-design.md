# Random agent launcher (`a`)

Launch an AI coding harness and model at random via a shell function `a`, configured in TOML, so interactive sessions and `dispatch` spread work evenly across installed harnesses without remembering per-CLI model or prompt flags.

## Approaches

- **Thin `a()` shell function + zero-dependency Bun/TS selector (chosen):** `a()` in `dot_bash_aliases` invokes a standalone TypeScript script via `bun`, which parses `~/.config/agent-launcher/config.toml` with built-in `Bun.TOML.parse()`, selects a harness and model, and emits the resolved argv back to `a()` to execute in the current shell. Chosen because `bun` is a `base` package on both macOS and Linux, requires no external dependencies, fits `bun test tests/*.test.ts`, and executing from `a()` preserves existing shell wrappers such as `pi()`'s OSC 52 handling.
- **Thin `a()` shell function + Python 3 helper (rejected):** Stdlib `tomllib` requires Python 3.11+, which is not guaranteed across Ubuntu hosts, whereas `bun` is managed on both platforms.
- **Pure bash/zsh (rejected):** Parsing TOML tables and arrays reliably in shell is brittle.

## Goals, non-goals, and constraints

- **Goals:** Even harness-first random distribution across installed harnesses; declarative TOML configuration of harnesses and their models; optional initial interactive prompt; `--dry-run` preview; `dispatch` skill integration.
- **Non-goals:** Quota-weighted distribution (deferred), CodexBar integration, forwarding arbitrary harness-specific CLI flags.
- **Anti-goals:** Failing because a configured harness is not installed on the current machine, or silently swallowing errors when no configured harness is available or config is invalid.
- **Constraints:** MUST work in both `bash` and `zsh` (via `dot_bash_aliases` / `dot_zsh_aliases`), on macOS and Linux, and MUST NOT require `bun install` dependencies.

## Design

### Configuration (`~/.config/agent-launcher/config.toml`)

Managed in chezmoi at `dot_config/agent-launcher/config.toml` (overridable via `AGENT_LAUNCHER_CONFIG` for testing or local overrides).

```toml
[harnesses.agy]
command = "agy"
model_flag = "--model"
prompt_flag = "-i"
models = [
  "gemini-4-neon-high",
  "claude-opus-5-5-high",
]

[harnesses.claude]
command = "claude"
model_flag = "--model"
models = [
  "fable",
  "opus",
  "sonnet",
]

[harnesses.pi]
command = "pi"
model_flag = "--model"
models = [
  "openai-codex/gpt-6.3-astra",
]
```

- Each `[harnesses.<name>]` entry MUST define a non-empty `command` string and a non-empty `models` array of non-empty strings.
- `model_flag` is optional and defaults to `"--model"`.
- `prompt_flag` is optional. When present, an initial prompt is passed as `[prompt_flag, prompt]`; when omitted, it is passed as a trailing positional argument.

### Selection and CLI behavior

- **Eligibility:** Filter configured harnesses to those whose `command` is found on `PATH`. Harnesses missing on the current machine are skipped.
- **Distribution:** Pick one eligible harness uniformly at random, then pick one model uniformly at random from that harness's `models`.
- **Invocation:**
  - `a` — launch an interactive session with the selected harness and model.
  - `a [prompt]` (or `a -- <prompt>`) — launch an interactive session with an initial prompt. Reject more than one positional prompt argument.
  - `a --dry-run [prompt]` — print the selected harness, model, and resolved command without launching.
  - `a -h` / `a --help` — print usage and exit `0`.
- **Execution & shell integration:** The selector (`dot_config/agent-launcher/select.ts`) prints a one-line notice to stderr (`a: <harness> (<model>)`) and emits NUL-delimited argv tokens on stdout. The `a()` shell function reads those tokens into an array and runs `"${cmd[@]}"` in the current shell so shell wrappers like `pi()` still apply.
- **Errors:** Missing/invalid config, unknown flags, or zero eligible harnesses MUST print a clear message to stderr and exit non-zero without launching anything.

### `dispatch` skill integration

Update `dot_agents/packages/exact_coding/exact_skills/dispatch/SKILL.md` Step 4 so that unless the user names a specific CLI, dispatched terminal sessions launch via `a "<brief prompt>"`. Because `a` prints the chosen harness and model to stderr on startup, Step 5's verification capture still identifies which CLI and model each tab is running.

### Verification

- Unit tests in `tests/agent-launcher.test.ts` (`bun test`) with injected RNG and executable lookup fakes covering TOML validation, unavailable-harness filtering, harness-first uniform selection, argv construction with and without `prompt_flag`, and `--dry-run`.
- Shell tests in `tests/agent-launcher-shell.test.sh` verifying `a()` under both `bash` and `zsh`, including prompts with spaces/newlines/dashes, `--dry-run`, `pi()` wrapper preservation, and error propagation.
