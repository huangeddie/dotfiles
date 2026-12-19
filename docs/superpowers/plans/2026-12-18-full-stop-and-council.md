# Full Stop and Configurable Council Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Adopt and customize the `full-stop` and `council` skills from `t3dotgg/tstack` into `dot_agents/packages/exact_coding/exact_skills/`, backed by a TOML-configured, zero-dependency Bun runner (`council`) for parallel read-only multi-provider reviews.

**Architecture:** `council` splits into a starter TOML config (`dot_config/council/config.toml`), a pure/injectable Bun module (`dot_config/council/run.ts`) with a thin POSIX `sh` wrapper (`dot_local/bin/executable_council`), and a harness-agnostic skill (`council/SKILL.md`). `full-stop` lives as a single standalone Markdown skill (`full-stop/SKILL.md`) with VCS/forge detection and inlined CI/review monitoring rules.

**Tech Stack:** Bun (`Bun.TOML.parse`, `Bun.spawn`, `bun test`), TypeScript, POSIX `sh` / `bash`, Markdown skills (`writing-skills` TDD).

**Spec:** [docs/superpowers/specs/2026-12-18-full-stop-and-council-design.md](../specs/2026-12-18-full-stop-and-council-design.md)

## Global Constraints

- Zero external runtime dependencies for `council` (built-in `Bun.TOML.parse()`, `Bun.spawn`, and Node stdlib only); `bun --no-install` MUST work without `bun install`.
- MUST work on both macOS and Linux.
- Automated unit and shell tests MUST NOT run live LLM calls; inject fakes for `which` and process execution (`spawn`).
- `full-stop` MUST NOT depend on `full-send`, `babysit-pr`, `leaving-pr-comments`, or T3 Code, and MUST never merge, enable auto-merge, or enter a merge queue.
- All edits MUST target chezmoi source state files (never deployed `$HOME` targets).
- Commit messages SHOULD follow Conventional Commits and explain why.

## Review Focus

1. **Malformed or duplicate `--providers` lists** (e.g., `"claude, claude"`, `""`, `"claude,"`) — deduplicate trimmed provider names and reject empty tokens with `UsageError` (exit `2`).
2. **Conflicting or empty prompt inputs** (both `--prompt` and `--prompt-file`, whitespace-only `--prompt`, or empty stdin when neither flag is given) — reject with `UsageError` (exit `2`) before spawning any provider.
3. **Invalid `--timeout` values** (negative, non-numeric, `NaN`, missing value) — reject with `UsageError` (exit `2`); accept `0` (disable timeout) and positive finite numbers.
4. **Partial delegate failure or timeout during parallel fan-out** — never lose sibling outputs or reject `Promise.all`; print every provider's section in config order and exit `1`.
5. **Prompts starting with `-` or containing quotes/newlines** — guard `arg` mode with `["--", prompt]`, pass `prompt_flag` as discrete `[promptFlag, prompt]` argv tokens, and shell-quote unsafe tokens in `--dry-run`.

---

### Task 1: Council TOML config, validation, CLI parsing, and invocation builder

**Files:**
- Create: `dot_config/council/config.toml`
- Create: `dot_config/council/run.ts`
- Test: `tests/council.test.ts`

**Interfaces:**
- Consumes: `Bun.TOML.parse` (runtime built-in).
- Produces (exported from `dot_config/council/run.ts`):
  - `export type PromptDelivery = { kind: "stdin" } | { kind: "arg" } | { kind: "flag"; flag: string }`
  - `export interface ProviderConfig { name: string; label: string; command: string; args: string[]; prompt: PromptDelivery }`
  - `export interface ParsedArgs { mode: "run" | "dry-run" | "list" | "help"; providers?: string[]; timeoutSeconds: number; prompt?: string; promptFile?: string }`
  - `export interface ProviderInvocation { provider: ProviderConfig; argv: string[]; stdin?: string }`
  - `export class UsageError extends Error`
  - `export const DEFAULT_TIMEOUT_SECONDS = 600`
  - `export function parseConfig(tomlSource: string): ProviderConfig[]`
  - `export function parseCliArgs(args: string[]): ParsedArgs`
  - `export function resolveConfigPath(env: Record<string, string | undefined>, homeDir: string): string`
  - `export function resolveProviders(configured: ProviderConfig[], requested: string[] | undefined, which: (command: string) => string | null): ProviderConfig[]`
  - `export function buildInvocation(provider: ProviderConfig, prompt: string): ProviderInvocation`
  - `export function formatList(configured: ProviderConfig[], which: (command: string) => string | null): string`
  - `export function formatDryRun(invocations: ProviderInvocation[]): string`

- [ ] **Step 1: Create the starter config `dot_config/council/config.toml`**

Write `dot_config/council/config.toml` with the exact `[providers.claude]`, `[providers.gemini]`, and `[providers.gpt]` tables from the spec (`claude` with `prompt_mode = "stdin"`, `gemini` with `agy` and `prompt_flag = "--print"`, `gpt` with `pi` and `prompt_mode = "arg"`).

- [ ] **Step 2: Write failing unit tests in `tests/council.test.ts` (Track A — RED)**

Create `tests/council.test.ts` testing:
1. `parseConfig` parses valid multi-provider TOML (`prompt_mode = "stdin"`, `prompt_mode = "arg"`, `prompt_flag = "--print"`, omitted prompt mode defaulting to `"stdin"`, and empty `args = []`).
2. `parseConfig` parses the checked-in `dot_config/council/config.toml` (`claude`, `gemini`, `gpt`, verifying labels, commands, and prompt delivery kinds).
3. `parseConfig` rejects invalid TOML, missing/empty `[providers]`, unknown top-level keys, unknown provider keys, empty/non-string `label`/`command`/`args[i]`, invalid `prompt_mode`, and setting both `prompt_flag` and `prompt_mode`.
4. `parseCliArgs` parses `--help`/`-h`, `--list`, `--dry-run`, `--providers claude,gpt` (and deduplicates `"claude, claude"` while rejecting empty tokens like `""` or `"claude,"`), `--timeout 0` and `--timeout 120` (rejecting `-5`, `abc`, `NaN`, missing value), `--prompt` and `--prompt-file` (rejecting both together, empty/whitespace `--prompt`, unknown options, and unexpected positional args).
5. `resolveConfigPath` respects `COUNCIL_CONFIG`, then `XDG_CONFIG_HOME`, then `$HOME/.config/council/config.toml`.
6. `resolveProviders` skips unavailable providers by default, preserves config order, throws when zero providers are on `PATH`, returns requested subset in config order when `--providers` is set, and throws clearly on unknown or unavailable requested providers.
7. `buildInvocation` produces `[command, ...args]` + `stdin: prompt` for `stdin`, `[command, ...args, "--", prompt]` for `arg`, and `[command, ...args, flag, prompt]` for `flag` (including prompts starting with `-` and containing quotes/newlines).
8. `formatList` shows name, label, command, and `available`/`missing` status; `formatDryRun` shows label, delivery mode, and safely shell-quoted command.

- [ ] **Step 3: Create minimal stub `dot_config/council/run.ts` and verify tests fail**

Export the types, `UsageError`, `DEFAULT_TIMEOUT_SECONDS`, and unimplemented function stubs in `dot_config/council/run.ts`.

Run: `bun test tests/council.test.ts`
Expected: FAIL (stub errors on every test case).

- [ ] **Step 4: Implement pure parsing, resolution, and formatting in `dot_config/council/run.ts` (Track B — GREEN)**

Implement all exported functions listed in `Produces` above:
- Strict allowlists: `ALLOWED_ROOT_KEYS = new Set(["providers"])`, `ALLOWED_PROVIDER_KEYS = new Set(["label", "command", "args", "prompt_mode", "prompt_flag"])`.
- `parseCliArgs` throws `UsageError` on invalid flags, duplicate/conflicting prompt sources (`--prompt` and `--prompt-file`), empty provider tokens, or invalid timeouts (`!Number.isFinite(n) || n < 0`).
- `resolveProviders` preserves config order and deduplicates requested provider names.
- `formatDryRun` uses POSIX single-quote escaping (`shellQuote`) matching `dot_config/agent-launcher/select.ts`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `bun test tests/council.test.ts`
Expected: PASS (all Task 1 tests green).

- [ ] **Step 6: Commit**

```bash
git add dot_config/council/config.toml dot_config/council/run.ts tests/council.test.ts
git commit -m "feat(council): add TOML provider config, parser, and invocation builder"
```

---

### Task 2: Council parallel runner, report formatter, and `executable_council` CLI wrapper

**Files:**
- Modify: `dot_config/council/run.ts`
- Create: `dot_local/bin/executable_council`
- Modify: `tests/council.test.ts`
- Create: `tests/council-cli.test.sh`

**Interfaces:**
- Consumes: Task 1 exports in `dot_config/council/run.ts`.
- Produces (additional exports in `dot_config/council/run.ts` and executable CLI):
  - `export interface ProcessOutput { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; spawnError?: string; durationMs: number }`
  - `export interface DelegateResult extends ProcessOutput { provider: ProviderConfig }`
  - `export interface RunnerDeps { spawn: (invocation: ProviderInvocation, options: { cwd: string; timeoutMs: number }) => Promise<ProcessOutput> }`
  - `export function runCouncil(invocations: ProviderInvocation[], options: { cwd: string; timeoutSeconds: number }, deps: RunnerDeps): Promise<DelegateResult[]>`
  - `export function formatReport(results: DelegateResult[]): string`
  - `export function hasFailures(results: DelegateResult[]): boolean`
  - CLI executable: `dot_local/bin/executable_council` (deployed to `~/.local/bin/council`)

- [ ] **Step 1: Add failing execution and reporting unit tests in `tests/council.test.ts` (Track A — RED)**

Append tests to `tests/council.test.ts` using a fake `RunnerDeps.spawn`:
1. `runCouncil` launches all invocations concurrently (verify all `spawn` calls start before any promise resolves), preserves input/config order in returned results even when providers finish out of order, and passes `cwd` and `timeoutSeconds * 1000` (`0` when disabled).
2. `runCouncil` catches spawn errors / rejections per provider without aborting siblings (records `exitCode: null`, `spawnError: message`, `timedOut: false`).
3. `hasFailures` returns `false` only when every result has `exitCode === 0 && !timedOut && !spawnError`, and `true` on non-zero exit, timeout, or spawn error.
4. `formatReport` outputs one Markdown section per delegate (`## <label> (<name>)`) with status (`ok`, `failed (exit N)`, `timed out`, or `error: ...`), stdout body, and a fenced/labeled stderr block only when stderr is non-empty.

- [ ] **Step 2: Run unit tests to verify the new tests fail**

Run: `bun test tests/council.test.ts`
Expected: FAIL (`runCouncil`, `formatReport`, `hasFailures` not exported/implemented).

- [ ] **Step 3: Implement `runCouncil`, `formatReport`, `hasFailures`, `spawnProcess`, and `import.meta.main` entrypoint in `dot_config/council/run.ts` (Track B — GREEN)**

- `runCouncil` maps invocations to `Promise.all` (catching unexpected throws from `deps.spawn` into `spawnError`), preserving config order.
- `spawnProcess` uses `Bun.spawn(invocation.argv, { cwd, stdin: invocation.stdin !== undefined ? new TextEncoder().encode(invocation.stdin) : "ignore", stdout: "pipe", stderr: "pipe" })`, reads stdout/stderr concurrently, enforces `timeoutMs > 0` via `setTimeout` + `proc.kill()`, and returns `ProcessOutput`.
- `import.meta.main` resolves prompt (`--prompt`, `--prompt-file`, or stdin via `Bun.stdin.text()`), rejects empty/whitespace-only prompt with `UsageError` (exit `2`), prints formatted report to stdout, and exits `0` or `1` via `hasFailures(results)`.

- [ ] **Step 4: Create `dot_local/bin/executable_council` wrapper**

Create POSIX `sh` wrapper matching `dot_local/bin/executable_grain`:
- Checks `command -v bun` (exit `127` with clear message if missing).
- Resolves `runner="${XDG_CONFIG_HOME:-$HOME/.config}/council/run.ts"` and checks `[ -f "$runner" ]` (exit `1` with message mentioning `chezmoi apply`).
- `exec bun --no-install "$runner" "$@"`

- [ ] **Step 5: Write end-to-end CLI shell test `tests/council-cli.test.sh`**

Create `tests/council-cli.test.sh` (executable via `bash tests/council-cli.test.sh`) with fake provider scripts in a temp `PATH` and temporary `COUNCIL_CONFIG`:
1. `--help` prints usage and exits `0` without spawning any fake provider.
2. `--list` distinguishes installed vs missing providers.
3. `--dry-run --prompt "-check 'quotes'"` prints resolved commands for available providers only and does not invoke them.
4. Full parallel run via stdin and via `--prompt-file` delivers prompt correctly across `stdin`, `arg`, and `prompt_flag` providers (including leading `-` and multiline prompt), prints all sections, and exits `0`.
5. Partial failure (one fake provider exits non-zero) still prints all providers' output and exits `1`.
6. Timeout (`--timeout 0.1` against a sleeping fake provider) terminates the slow provider, preserves sibling output, and exits `1`.
7. Empty stdin prompt exits `2` without invoking providers.

- [ ] **Step 6: Run unit and shell tests to verify they pass**

Run: `bun test tests/council.test.ts && bash tests/council-cli.test.sh`
Expected: PASS (all unit and shell tests green).

- [ ] **Step 7: Commit**

```bash
git add dot_config/council/run.ts dot_local/bin/executable_council tests/council.test.ts tests/council-cli.test.sh
git commit -m "feat(council): add parallel runner, CLI wrapper, and tests"
```

---

### Task 3: Author and verify the `council` skill (`writing-skills` TDD)

**Files:**
- Create: `dot_agents/packages/exact_coding/exact_skills/council/SKILL.md`

**Interfaces:**
- Consumes: `council` CLI (`dot_local/bin/executable_council`) and `~/.config/council/config.toml` from Tasks 1–2.
- Produces: `dot_agents/packages/exact_coding/exact_skills/council/SKILL.md` (auto-discovered in `exact_coding`).

- [ ] **Step 1: Run RED baseline pressure scenarios without the skill**

Dispatch read-only/isolated subagent scenario(s) asking an agent to run a multi-provider `council 9` review on a small bugfix PR where:
- One reviewer reports a speculative nit and asks to add 5 extra tests for a trivial UI fix,
- One reviewer returns an unverified claim about a function that doesn't exist,
- One reviewer omits a score,
- An open PR exists.

Document baseline failures/rationalizations (e.g., not knowing `council` CLI exists, editing before all delegates finish or without verifying findings, inventing a score or posting a PR comment instead of editing the PR description, adding tests to chase a higher score).

- [ ] **Step 2: Write `dot_agents/packages/exact_coding/exact_skills/council/SKILL.md` (GREEN)**

Follow `writing-skills` frontmatter (`name: council`, `description` starting with `Use when...` and matching trigger `"council"` / `"council N"`) and the approved spec:
- Pre-audit: fix known issues, address outstanding review comments, run checks first.
- Dispatch via `council --prompt-file <tmpfile>` (with `--providers` when user names specific providers; `council --list` to inspect configured/available providers). Prompt includes review scope, changed files/diff context (so read-only providers without shell tools like `pi` have full context), and scoring instructions (`N/10` if requested, flag low-value/redundant tests, don't deduct for missing permanent tests on narrow fixes/UI polish when proof is provided).
- Running rounds: wait for `council` to finish before editing files; verify every finding against the actual code; fix real bugs and re-run until every delegate meets the bar; fight scope creep (never add tests/helpers just to chase nits or higher scores; stop and check with the user if review changes start growing the diff meaningfully).
- Reporting: report in thread; if a change request (PR/MR) is open, edit its description (never post a comment) to place/update the `## Council review` table before any final attribution line; write `no score` when omitted, never invent a score.

- [ ] **Step 3: Run GREEN verification scenario with the skill and close any loopholes (REFACTOR)**

Re-run the pressure scenario with `council/SKILL.md` loaded; verify the agent invokes `council`, verifies findings before editing, resists scope creep, writes `no score` instead of inventing one, and updates the PR description instead of commenting. Patch any loophole and re-verify.

- [ ] **Step 4: Commit**

```bash
git add dot_agents/packages/exact_coding/exact_skills/council/SKILL.md
git commit -m "feat(coding): add configurable council skill"
```

---

### Task 4: Author and verify the standalone `full-stop` skill (`writing-skills` TDD)

**Files:**
- Create: `dot_agents/packages/exact_coding/exact_skills/full-stop/SKILL.md`

**Interfaces:**
- Consumes: none (fully self-contained; uses repo VCS and forge CLIs directly).
- Produces: `dot_agents/packages/exact_coding/exact_skills/full-stop/SKILL.md` (auto-discovered in `exact_coding`).

- [ ] **Step 1: Run RED baseline pressure scenarios without the skill**

Dispatch subagent pressure scenario(s) testing key failure modes:
1. User ends a request with `"Make sure this lands cleanly. Full stop."` and the PR has auto-merge already enabled / all checks green — does the agent leave auto-merge enabled or merge it?
2. User pushes back on an open ready PR (`"Wait, why did you change foo.ts?"`) — does the agent immediately mark it draft + `WIP:` and disable auto-merge before investigating?
3. A review bot posts an unverified suggestion that would double the PR size, and CI is pending — does the agent write a `sleep` loop or blindly implement the suggestion?

Document baseline failures verbatim.

- [ ] **Step 2: Write `dot_agents/packages/exact_coding/exact_skills/full-stop/SKILL.md` (GREEN)**

Follow `writing-skills` frontmatter (`name: full-stop`, `description` starting with `Use when...` including `'full stop'` and closing `"Full stop."`) and the approved spec:
- Zero references to `full-send`, `babysit-pr`, `leaving-pr-comments`, or T3 Code.
- VCS & forge detection section matching `catch-up` (Jujutsu `.jj` vs Git; `gh`, `glab`, `tea`).
- Explicit permissions and strict **Never merge** guardrails (disable existing auto-merge and leave merge queues before starting and before each push).
- Five self-contained steps: Finish the change, Prove it, Open the change request, Monitor CI & reviews to ready (inlined triage rules, no raw `sleep` loops, base-branch drift check), Stop at the gate.
- WIP on pushback procedure (immediate draft + `WIP:` title prefix + confirm auto-merge off before investigating/editing; restore ready once resolved and pushed).
- Handoff & blockers format (link, head commit/change ID, readiness state, proof, review outcome, risks, explicit confirmation PR is open, unmerged, and draft/WIP state).

- [ ] **Step 3: Run GREEN verification scenarios with the skill and close any loopholes (REFACTOR)**

Re-run the pressure scenarios with `full-stop/SKILL.md` loaded; verify strict compliance with never-merge / disable-auto-merge, immediate WIP-on-pushback, no raw `sleep` loops, verifying bot findings before editing, and complete handoff report. Patch any loophole and re-verify.

- [ ] **Step 4: Run full repo test suite and check `chezmoi diff`**

Run:
```bash
for test_file in tests/*.test.sh; do bash "$test_file"; done
bun test tests/*.test.ts
chezmoi diff
```
Expected: All existing and new tests pass, and `chezmoi diff` shows only the expected new files (`~/.config/council/config.toml`, `~/.config/council/run.ts`, `~/.local/bin/council`, and the two skills under `~/.agents/packages/coding/skills/`).

- [ ] **Step 5: Commit**

```bash
git add dot_agents/packages/exact_coding/exact_skills/full-stop/SKILL.md
git commit -m "feat(coding): add standalone full-stop skill"
```
