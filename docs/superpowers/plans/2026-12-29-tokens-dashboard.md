# tokens Live OpenTUI Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a chezmoi-managed OpenTUI (`@opentui/core`) Bun dashboard (`tokens`) that live-monitors 5-hour/weekly quota capacity and local token volume across the harnesses configured in `~/.config/agent-launcher/config.toml`.

**Architecture:** Separate pure domain state, formatting, and CLI parsing (`dot_config/tokens/model.ts`), narrow-interface per-harness collectors and refresh coordination (`dot_config/tokens/collectors/*.ts`), OpenTUI rendering (`dot_config/tokens/ui.ts`), and the real-I/O composition root (`dot_config/tokens/main.ts`). Reuse `parseConfig` and `resolveConfigPath` directly from `../agent-launcher/select`, and package with a POSIX wrapper (`dot_local/bin/executable_tokens`) and `run_onchange_` Bun installer matching `grain`.

**Tech Stack:** Bun (`>=1.4.0`), TypeScript (strict), `@opentui/core` (`0.5.12`), chezmoi Go templates, `bun:test`, Bash.

**Spec:** [2026-12-29-tokens-dashboard-design.md](../specs/2026-12-29-tokens-dashboard-design.md)

## Global Constraints

- Runtime: Bun `>=1.4.0` (matching Bun lockfile v2 in `tests/bun-project-dependencies.test.sh`) and pinned `@opentui/core` `0.5.12`; no React/Solid wrappers or runtime validation libraries.
- Packaging: `dot_config/tokens/`, `dot_local/bin/executable_tokens` (`bun --no-install`), and `run_onchange_after_install-tokens-dependencies.sh.tmpl` honoring both `packagePolicy.deniedPrefixes` and legacy `blocked_prefixes` for `bun` and `@opentui/core`.
- Config source: read `AGENT_LAUNCHER_CONFIG` / `${XDG_CONFIG_HOME:-$HOME/.config}/agent-launcher/config.toml` via `parseConfig` and `resolveConfigPath` from `../agent-launcher/select`; never mutate `config.toml` or credentials.
- Cross-platform: Linux and macOS support, including Claude credential lookup from `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json` and macOS Keychain fallback (`security find-generic-password -s "Claude Code-credentials" -w`).
- Security and hygiene: never log or display credential tokens; strip ANSI/control characters from all external strings; bound subprocesses (`agy` 15s, `codex app-server` 10s) and HTTP requests (`claude` 10s) with timeouts and kill timed-out children.
- UI style: minimal, icon-forward, baked into terminal background without heavy decorative boxes or emojis; restore terminal state on quit and errors.
- Unit tests: fast, deterministic, practical fakes over mocks; zero real network calls, real subprocesses, or TTY dependencies in `tests/tokens-*.test.ts`. No live network/harness QA in automated tests or CI.

## Review Focus

- **ANSI/control escape injection in upstream output:** spinner/progress sequences (`\r`, `\x1b[...`) or control chars in `agy` stderr, HTTP error bodies, or bucket labels must be stripped and bounded before rendering (pinned in Tasks 1 and 2).
- **Transient remote failures wiping good quota state:** a failed or timed-out refresh after a prior success must preserve prior `buckets`, `localTokens`, and `lastSuccessAtMs` while transitioning status to `"stale"` with the sanitized error (pinned in Task 1).
- **Streaming JSONL chunk double-counting and partial tail lines:** Claude streaming chunks sharing a `message.id` (or `requestId`) must be deduplicated to their latest usage, and truncated/malformed JSONL lines written mid-turn in Claude or Codex logs must be ignored without aborting the scan (pinned in Tasks 2 and 3).
- **Out-of-range percentages, elapsed reset timestamps, and null optional windows:** percentages must clamp finite numbers to `0..100` and reject non-finite values; elapsed `resetAt` values must format as `"now"` and null/invalid timestamps as `"—"`; null optional buckets (e.g. `seven_day_opus: null`) must be skipped (pinned in Tasks 1, 2, and 3).
- **Credential leakage in errors, overlapping refresh timers, and invalid config reloads:** Claude collector errors must redact/omit bearer tokens; per-harness refresh coordination must deduplicate overlapping in-flight polls; a malformed `config.toml` reload must retain the previous harness list with a non-fatal header warning (pinned in Tasks 1 and 3).

---

### Task 1: Project Scaffolding and Domain Model (`model.ts`)

**Files:**
- Create: `dot_config/tokens/package.json`
- Create: `dot_config/tokens/tsconfig.json`
- Create: `dot_config/tokens/bun.lock`
- Create: `dot_config/tokens/model.ts`
- Test: `tests/tokens-model.test.ts`

**Interfaces:**
- Consumes: `HarnessConfig`, `ModelConfig` from `../agent-launcher/select`
- Produces in `dot_config/tokens/model.ts`:
  - Types:
    - `ParsedArgs`: `{ help: boolean; intervalSeconds: number }`
    - `QuotaWindow`: `"5h" | "weekly" | string`
    - `QuotaBucket`: `{ id: string; group: string; label: string; window: QuotaWindow; remainingPercent: number; resetAt: string | null; primary?: boolean }`
    - `ModelTokenCount`: `{ model: string; inputTokens: number; cachedInputTokens: number; cacheWriteTokens: number; outputTokens: number; totalTokens: number }`
    - `LocalTokenUsage`: `{ today: { inputTokens: number; cachedInputTokens: number; cacheWriteTokens: number; outputTokens: number; totalTokens: number }; byModel: ModelTokenCount[]; scannedFiles: number }`
    - `HarnessStatus`: `"loading" | "live" | "cached" | "stale" | "error" | "missing" | "unsupported"`
    - `HarnessSnapshot`: `{ name: string; command: string; models: ModelConfig[]; status: HarnessStatus; source: "live" | "local-cache" | "none"; plan: string | null; credits: string | null; buckets: QuotaBucket[]; localTokens: LocalTokenUsage | null; lastSuccessAtMs: number | null; lastAttemptAtMs: number | null; error: string | null; refreshing: boolean }`
    - `DashboardState`: `{ harnesses: HarnessSnapshot[]; selectedIndex: number; expanded: Record<string, boolean>; nowMs: number; configWarning: string | null }`
    - `DashboardAction`:
      - `{ type: "move"; delta: number }`
      - `{ type: "toggleExpand" }`
      - `{ type: "refreshStart"; harnessName?: string; nowMs: number }`
      - `{ type: "refreshResult"; snapshot: HarnessSnapshot }`
      - `{ type: "localTokensResult"; harnessName: string; localTokens: LocalTokenUsage | null; nowMs: number }`
      - `{ type: "tick"; nowMs: number }`
      - `{ type: "configReload"; harnesses: readonly HarnessConfig[]; available: ReadonlySet<string>; nowMs: number }`
      - `{ type: "configWarning"; message: string | null }`
  - Functions:
    - `DEFAULT_INTERVAL_SECONDS = 60`, `LOCAL_REFRESH_SECONDS = 5`
    - `parseArgs(argv: readonly string[]): ParsedArgs`
    - `sanitizeTerminalText(text: string, maxLength?: number): string`
    - `remainingFromUsedPercent(usedPercent: number): number`
    - `remainingFromFraction(fraction: number): number`
    - `formatTokenCount(count: number): string`
    - `formatCountdown(resetAtIso: string | null, nowMs: number): string`
    - `formatAge(timestampMs: number | null, nowMs: number): string`
    - `renderProgressBar(remainingPercent: number, width: number): string`
    - `createInitialState(harnesses: readonly HarnessConfig[], available: ReadonlySet<string>, nowMs: number): DashboardState`
    - `mergeHarnessUpdate(prev: HarnessSnapshot, next: HarnessSnapshot): HarnessSnapshot`
    - `updateDashboard(state: DashboardState, action: DashboardAction): DashboardState`

- [ ] **Step 1: Scaffold `dot_config/tokens/package.json`, `tsconfig.json`, and `bun.lock`**

Create `dot_config/tokens/package.json` matching `dot_config/grain/package.json` (`name: "tokens"`, `engines.bun: ">=1.4.0"`, `@opentui/core: "0.5.12"`, `@types/bun: "1.4.2"`, `typescript: "5.9.3"`, `scripts.typecheck: "bun ./node_modules/typescript/bin/tsc --noEmit"`) and `dot_config/tokens/tsconfig.json` (`include: ["*.ts", "collectors/*.ts"]`, strict + `noUncheckedIndexedAccess`). Run `bun install --cwd dot_config/tokens` to generate lockfile v2 (`dot_config/tokens/bun.lock`).

- [ ] **Step 2: Write failing unit tests in `tests/tokens-model.test.ts`**

Create `tests/tokens-model.test.ts` testing:
```ts
test("parseArgs_defaults_to_60s_interval_without_help", () => {
  expect(parseArgs([])).toEqual({ help: false, intervalSeconds: 60 });
});
test("parseArgs_accepts_interval_and_help_and_rejects_invalid_values", () => {
  expect(parseArgs(["--interval", "30"])).toEqual({ help: false, intervalSeconds: 30 });
  expect(parseArgs(["--interval=15"])).toEqual({ help: false, intervalSeconds: 15 });
  expect(parseArgs(["--help"])).toEqual({ help: true, intervalSeconds: 60 });
  expect(parseArgs(["-h"])).toEqual({ help: true, intervalSeconds: 60 });
  expect(() => parseArgs(["--interval", "0"])).toThrow();
  expect(() => parseArgs(["--interval", "abc"])).toThrow();
  expect(() => parseArgs(["--unknown"])).toThrow();
  expect(() => parseArgs(["positional"])).toThrow();
});
test("sanitizeTerminalText_strips_ansi_csi_osc_and_control_chars_and_truncates", () => {
  expect(sanitizeTerminalText("\r⠋ \x1b[31merror\x1b[0m\x1b]0;title\x07\nnext")).toBe("⠋ error next");
  expect(sanitizeTerminalText("a".repeat(200), 20)).toBe(`${"a".repeat(19)}…`);
});
test("percentage_helpers_clamp_finite_values_and_reject_non_finite", () => {
  expect(remainingFromUsedPercent(59)).toBe(41);
  expect(remainingFromUsedPercent(105)).toBe(0);
  expect(remainingFromUsedPercent(-4)).toBe(100);
  expect(() => remainingFromUsedPercent(Number.NaN)).toThrow();
  expect(remainingFromFraction(0.774)).toBe(77);
  expect(remainingFromFraction(-0.1)).toBe(0);
  expect(remainingFromFraction(1.2)).toBe(100);
  expect(() => remainingFromFraction(Number.POSITIVE_INFINITY)).toThrow();
});
test("formatTokenCount_formats_units_compactly", () => {
  expect(formatTokenCount(0)).toBe("0");
  expect(formatTokenCount(950)).toBe("950");
  expect(formatTokenCount(12_400)).toBe("12.4k");
  expect(formatTokenCount(16_882_837)).toBe("16.9M");
  expect(formatTokenCount(1_250_000_000)).toBe("1.3B");
});
test("formatCountdown_handles_future_elapsed_and_invalid_timestamps", () => {
  const now = Date.parse("2026-12-30T03:00:00Z");
  expect(formatCountdown("2026-12-30T03:23:00Z", now)).toBe("23m");
  expect(formatCountdown("2026-12-30T05:15:00Z", now)).toBe("2h 15m");
  expect(formatCountdown("2027-01-02T21:00:00Z", now)).toBe("3d 18h");
  expect(formatCountdown("2026-12-30T02:59:00Z", now)).toBe("now");
  expect(formatCountdown(null, now)).toBe("—");
  expect(formatCountdown("not-a-date", now)).toBe("—");
});
test("renderProgressBar_scales_and_clamps_to_width", () => {
  expect(renderProgressBar(50, 10)).toBe("█████░░░░░");
  expect(renderProgressBar(0, 4)).toBe("░░░░");
  expect(renderProgressBar(100, 4)).toBe("████");
  expect(renderProgressBar(50, 0)).toBe("");
});
test("mergeHarnessUpdate_preserves_last_good_data_as_stale_on_error", () => {
  // prev has status "live", buckets, localTokens, lastSuccessAtMs = 1000
  // next has status "error", empty buckets, localTokens = null, error = "HTTP 429"
  // merged has status "stale", keeps prev.buckets, prev.localTokens, prev.lastSuccessAtMs = 1000, error = "HTTP 429", refreshing = false
});
test("mergeHarnessUpdate_stays_error_when_no_prior_success", () => {
  // prev has status "loading", lastSuccessAtMs = null; next has status "error" -> merged status "error"
});
test("updateDashboard_handles_selection_clamping_expand_toggle_and_configReload", () => {
  // move clamps 0..len-1, toggleExpand flips expanded[selected.name],
  // configReload preserves snapshots for retained harnesses, adds new ones as loading/missing,
  // removes deleted harnesses, clears configWarning, and clamps selectedIndex
});
test("updateDashboard_configWarning_preserves_existing_harnesses_and_selection", () => {
  // dispatching { type: "configWarning", message: "Invalid TOML" } keeps state.harnesses,
  // state.selectedIndex, and state.expanded untouched while setting sanitized configWarning
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `bun test tests/tokens-model.test.ts`
Expected: FAIL because `dot_config/tokens/model.ts` does not exist yet.

- [ ] **Step 4: Implement `dot_config/tokens/model.ts`**

Implement all exported types and pure functions listed in Interfaces above. Ensure `sanitizeTerminalText` strips ANSI CSI (`\x1b\[[0-?]*[ -/]*[@-~]`), OSC (`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`), and ASCII control chars (collapsing newlines/CR/tabs to single spaces), and never mutates input arrays or snapshots.

- [ ] **Step 5: Run tests and typecheck**

Run: `bun test tests/tokens-model.test.ts && bun run --cwd dot_config/tokens typecheck`
Expected: all tests PASS and `tsc --noEmit` exits 0.

- [ ] **Step 6: Commit**

```bash
git add -- dot_config/tokens/package.json dot_config/tokens/tsconfig.json dot_config/tokens/bun.lock dot_config/tokens/model.ts tests/tokens-model.test.ts
git commit -m "feat(tokens): add project scaffold and dashboard domain model"
```

---

### Task 2: `agy` and `codex` Collectors

**Files:**
- Create: `dot_config/tokens/collectors/types.ts`
- Create: `dot_config/tokens/collectors/agy.ts`
- Create: `dot_config/tokens/collectors/codex.ts`
- Test: `tests/tokens-collectors.test.ts`

**Interfaces:**
- Consumes: `HarnessSnapshot`, `LocalTokenUsage`, `QuotaBucket`, `remainingFromFraction`, `remainingFromUsedPercent`, `sanitizeTerminalText` from `../model`; `HarnessConfig`, `ModelConfig` from `../../agent-launcher/select`
- Produces in `dot_config/tokens/collectors/types.ts`:
  - `ProcessRequest`: `{ argv: readonly string[]; stdin?: string; timeoutMs: number }`
  - `ProcessResult`: `{ exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean }`
  - `ProcessRunner`: `{ run(request: ProcessRequest): Promise<ProcessResult> }`
  - `FileEntry`: `{ path: string; mtimeMs: number }`
  - `FileSystem`: `{ readText(path: string): Promise<string | null>; listFiles(dir: string, suffix: string): Promise<FileEntry[]> }`
  - `HttpResponse`: `{ status: number; ok: boolean; body: string }`
  - `HttpClient`: `{ get(url: string, headers: Record<string, string>, timeoutMs: number): Promise<HttpResponse> }`
- Produces in `dot_config/tokens/collectors/agy.ts`:
  - `AGY_TIMEOUT_MS = 15_000`
  - `parseAgyUsage(stdout: string, configuredModels: readonly ModelConfig[]): QuotaBucket[]`
  - `collectAgy(harness: HarnessConfig, deps: { runner: ProcessRunner; now: () => number }): Promise<HarnessSnapshot>`
- Produces in `dot_config/tokens/collectors/codex.ts`:
  - `CODEX_RPC_TIMEOUT_MS = 10_000`
  - `parseCodexRateLimits(raw: unknown): { buckets: QuotaBucket[]; plan: string | null; credits: string | null }`
  - `parseCodexSessionLines(lines: Iterable<string>, dayStartMs: number, dayEndMs: number): { localTokens: LocalTokenUsage; latestRateLimits: unknown | null; latestRateLimitsAtMs: number | null }`
  - `collectCodex(harness: HarnessConfig, deps: { runner: ProcessRunner; fs: FileSystem; codexHome: string; now: () => number; dayBounds: (nowMs: number) => { startMs: number; endMs: number } }): Promise<HarnessSnapshot>`
  - `collectCodexLocal(deps: { fs: FileSystem; codexHome: string; now: () => number; dayBounds: (nowMs: number) => { startMs: number; endMs: number } }): Promise<LocalTokenUsage | null>`

- [ ] **Step 1: Write failing tests for `agy` and `codex` in `tests/tokens-collectors.test.ts`**

Add deterministic fake-based tests asserting:
- `parseAgyUsage_extracts_groups_marks_configured_model_group_primary_and_normalizes_fractions`: parses realistic `agy usage --json` fixture with `"Gemini Models"` (`gemini-weekly` 0.8209, `gemini-5h` 0.7709) and `"Claude and GPT models"` (1.0, 1.0); with `models: [{ name: "gemini-4-neon-high" }]`, marks Gemini buckets `primary: true` and others `primary: false`, rounds to `82` and `77`.
- `collectAgy_sanitizes_ansi_spinner_stderr_on_nonzero_exit_and_timeout`: fake runner returning exitCode `1` with `"\r⠋ Fetching...\x1b[31mauth expired\x1b[0m"` produces `status: "error"` and ANSI-free `error`; timed-out result produces `error` mentioning timeout.
- `parseCodexRateLimits_handles_app_server_camelCase_and_session_snake_case`: parses both `GetAccountRateLimitsResponse` (`result.rateLimits.primary.usedPercent = 59`, `windowDurationMins = 300`, `resetsAt = 1798602512`, `planType = "plus"`, `credits.balance = "19211.4833900000"`) and rollout JSONL snake_case (`used_percent`, `window_minutes`, `resets_at`) into `remainingPercent: 41`, ISO `resetAt`, `plan: "plus"`, formatted credits, skipping null windows.
- `parseCodexSessionLines_sums_today_last_token_usage_ignores_yesterday_and_skips_corrupt_lines`: given mixed yesterday/today `token_count` events plus a truncated JSON tail line, sums only today's `last_token_usage` (`input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `total_tokens`) and returns the newest `rate_limits`.
- `collectCodex_uses_app_server_jsonrpc_and_falls_back_to_local_session_rate_limits`:
  - Happy path: asserts `runner.run` receives `[harness.command, "app-server"]` with newline-delimited JSON-RPC `initialize`, `initialized`, and `account/rateLimits/read` on stdin, returns `status: "live"`, `source: "live"`, plus local today tokens.
  - Fallback path: when `app-server` fails/times out but a session JSONL contains `rate_limits`, returns `status: "cached"`, `source: "local-cache"`, with those fallback buckets, local tokens, and a sanitized error note explaining live fetch failed.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/tokens-collectors.test.ts`
Expected: FAIL because `collectors/agy.ts` and `collectors/codex.ts` do not exist yet.

- [ ] **Step 3: Implement `dot_config/tokens/collectors/types.ts`, `agy.ts`, and `codex.ts`**

- `agy.ts`: invoke `[harness.command, "usage", "--json"]` with `AGY_TIMEOUT_MS`; validate `status === "SUCCESS"` and `command.data.groups`; match primary group from configured model names (`gemini` -> group matching `/gemini/i`, `claude`/`gpt`/`o1`/`o3`/`o4` -> `/claude|gpt/i`, fallback to first group); sanitize all labels and errors.
- `codex.ts`: send 3-line JSON-RPC payload on stdin to `[harness.command, "app-server"]` (`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"tokens","version":"0.1.0"}}}\n{"jsonrpc":"2.0","method":"initialized","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"account/rateLimits/read","params":null}\n`); scan stdout lines for JSON object with `id === 2` and `result`; convert Unix seconds `resetsAt` to ISO 8601 (`new Date(resetsAt * 1000).toISOString()`); map `windowDurationMins <= 360` -> `"5h"`, `>= 1440` -> `"weekly"`. When scanning `codexHome/sessions`, read files with `mtimeMs >= dayStartMs` for today's totals plus the single newest file overall if needed for fallback `rate_limits`.

- [ ] **Step 4: Run tests and typecheck**

Run: `bun test tests/tokens-collectors.test.ts && bun run --cwd dot_config/tokens typecheck`
Expected: PASS and `tsc --noEmit` exits 0.

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/collectors/types.ts dot_config/tokens/collectors/agy.ts dot_config/tokens/collectors/codex.ts tests/tokens-collectors.test.ts
git commit -m "feat(tokens): add agy and codex quota and local token collectors"
```

---

### Task 3: `claude` Collector, Registry, and Refresh Coordinator

**Files:**
- Create: `dot_config/tokens/collectors/claude.ts`
- Create: `dot_config/tokens/collectors/registry.ts`
- Modify: `tests/tokens-collectors.test.ts`

**Interfaces:**
- Consumes: `types.ts`, `agy.ts`, `codex.ts`; `HarnessSnapshot`, `LocalTokenUsage`, `QuotaBucket`, `remainingFromUsedPercent`, `sanitizeTerminalText` from `../model`; `HarnessConfig` from `../../agent-launcher/select`
- Produces in `dot_config/tokens/collectors/claude.ts`:
  - `CLAUDE_HTTP_TIMEOUT_MS = 10_000`
  - `CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"`
  - `ClaudeCredential`: `{ accessToken: string; expiresAtMs: number | null; subscriptionType: string | null }`
  - `ClaudeCredentialStore`: `{ read(): Promise<ClaudeCredential | null> }`
  - `parseClaudeCredentialsJson(rawJson: string): ClaudeCredential | null`
  - `parseClaudeOAuthUsage(raw: unknown): { buckets: QuotaBucket[]; extraUsage: string | null }`
  - `parseClaudeProjectLines(lines: Iterable<string>, dayStartMs: number, dayEndMs: number): LocalTokenUsage`
  - `collectClaude(harness: HarnessConfig, deps: { http: HttpClient; credentials: ClaudeCredentialStore; fs: FileSystem; claudeConfigDir: string; now: () => number; dayBounds: (nowMs: number) => { startMs: number; endMs: number } }): Promise<HarnessSnapshot>`
  - `collectClaudeLocal(deps: { fs: FileSystem; claudeConfigDir: string; now: () => number; dayBounds: (nowMs: number) => { startMs: number; endMs: number } }): Promise<LocalTokenUsage | null>`
- Produces in `dot_config/tokens/collectors/registry.ts`:
  - `CollectorContext`: `{ runner: ProcessRunner; http: HttpClient; claudeCredentials: ClaudeCredentialStore; fs: FileSystem; which: (command: string) => string | null; claudeConfigDir: string; codexHome: string; now: () => number; dayBounds: (nowMs: number) => { startMs: number; endMs: number } }`
  - `resolveCollectorKind(harness: HarnessConfig): "agy" | "claude" | "codex" | "unsupported"`
  - `collectHarness(harness: HarnessConfig, ctx: CollectorContext): Promise<HarnessSnapshot>`
  - `collectLocalTokens(harness: HarnessConfig, ctx: CollectorContext): Promise<LocalTokenUsage | null>`
  - `createRefreshCoordinator(ctx: CollectorContext): { refreshAll(harnesses: readonly HarnessConfig[], onResult: (snapshot: HarnessSnapshot) => void): Promise<void>; refreshLocal(harnesses: readonly HarnessConfig[], onResult: (harnessName: string, usage: LocalTokenUsage | null) => void): Promise<void> }`

- [ ] **Step 1: Add failing tests for `claude` and `registry` in `tests/tokens-collectors.test.ts`**

Add tests asserting:
- `parseClaudeOAuthUsage_maps_five_hour_seven_day_model_buckets_and_skips_nulls`: parses `{ five_hour: { utilization: 37, resets_at: "..." }, seven_day: { utilization: 26, resets_at: "..." }, seven_day_opus: null, seven_day_sonnet: { utilization: 1, resets_at: "..." }, extra_usage: { is_enabled: true, used_credits: 4.5, monthly_limit: 50, utilization: 9 } }` -> `five_hour` (`remainingPercent: 63`, `primary: true`), `seven_day` (`remainingPercent: 74`, `primary: true`), `seven_day_sonnet` (`remainingPercent: 99`, `primary: false`), skips `seven_day_opus`, formats `extraUsage`.
- `parseClaudeProjectLines_deduplicates_streaming_message_ids_filters_today_and_skips_corrupt_lines`: given two assistant lines with identical `message.id` (streaming update with higher `output_tokens`), a line from yesterday, a non-assistant line, and a truncated JSON line -> counts the deduplicated message once with its final usage, splits `inputTokens`, `cachedInputTokens` (`cache_read_input_tokens`), `cacheWriteTokens` (`cache_creation_input_tokens`), `outputTokens`, and `byModel`.
- `collectClaude_sends_oauth_beta_header_and_never_leaks_bearer_token_on_error`:
  - Happy path: asserts `http.get` called with `CLAUDE_USAGE_URL`, `Authorization: Bearer <token>`, and `anthropic-beta: oauth-2025-04-20`; returns `status: "live"` with buckets + local tokens.
  - Error path: if `http.get` throws or returns 401 echoing the secret token in the message/body, the resulting `snapshot.error` MUST NOT contain the secret token string, and `localTokens` is still populated.
  - Missing/expired credential path: returns `status: "cached"` when local tokens exist (or `"error"` if none) with clear non-leaking reason (`"credentials missing"` / `"credentials expired"`).
- `registry_marks_missing_and_unsupported_harnesses_explicitly`: harness missing from `which` returns `status: "missing"`; unknown harness name/command (`pi`) returns `status: "unsupported"`.
- `refreshCoordinator_deduplicates_overlapping_in_flight_polls_per_harness`: starting a second `refreshAll` while the first harness promise is still pending invokes that harness's collector only once, while still invoking already-idle harnesses.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/tokens-collectors.test.ts`
Expected: FAIL because `collectors/claude.ts` and `collectors/registry.ts` do not exist yet.

- [ ] **Step 3: Implement `dot_config/tokens/collectors/claude.ts` and `dot_config/tokens/collectors/registry.ts`**

- `claude.ts`: read `claudeAiOauth.accessToken`, `expiresAt`, `subscriptionType` in `parseClaudeCredentialsJson`; redact any occurrence of `cred.accessToken` from error messages before returning; deduplicate Claude JSONL assistant entries by `message.id ?? requestId` in a `Map` (preserving latest entry per key) before summing; compute `totalTokens = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens`.
- `registry.ts`: match `harness.name` or basename of `harness.command` against `agy`, `claude`, `codex`; track `inFlightRemote: Set<string>` and `inFlightLocal: Set<string>` inside `createRefreshCoordinator` and deliver results per harness via callback as each settles.

- [ ] **Step 4: Run tests and typecheck**

Run: `bun test tests/tokens-collectors.test.ts && bun run --cwd dot_config/tokens typecheck`
Expected: PASS and `tsc --noEmit` exits 0.

- [ ] **Step 5: Commit**

```bash
git add -- dot_config/tokens/collectors/claude.ts dot_config/tokens/collectors/registry.ts tests/tokens-collectors.test.ts
git commit -m "feat(tokens): add claude collector and per-harness refresh coordinator"
```

---

### Task 4: OpenTUI Dashboard View and Composition Root (`ui.ts`, `main.ts`)

**Files:**
- Create: `dot_config/tokens/ui.ts`
- Create: `dot_config/tokens/main.ts`

**Interfaces:**
- Consumes: `model.ts`, `collectors/registry.ts`, `collectors/claude.ts` (`parseClaudeCredentialsJson`), `parseConfig` and `resolveConfigPath` from `../agent-launcher/select`, `@opentui/core`
- Produces in `dot_config/tokens/ui.ts`:
  - `DashboardController`: `{ dispatch(action: DashboardAction): void; getState(): DashboardState; cleanup(): void }`
  - `mountDashboard(renderer: CliRenderer, initialState: DashboardState, callbacks: { onRefresh: () => void; onQuit: () => void }): DashboardController`
- Produces in `dot_config/tokens/main.ts`:
  - CLI entrypoint wiring:
    - `parseArgs` + `--help` exit before TTY check
    - TTY check (`process.stdin.isTTY && process.stdout.isTTY`)
    - Real `ProcessRunner` (`Bun.spawn` with `timeoutMs` timer + `SIGKILL` on timeout/shutdown, tracking active children for immediate kill on exit)
    - Real `HttpClient` (`fetch` with `AbortSignal.timeout(timeoutMs)`)
    - Real `ClaudeCredentialStore` (reads `${CLAUDE_CONFIG_DIR:-~/.claude}/.credentials.json`, falling back on `darwin` to `security find-generic-password -s "Claude Code-credentials" -w` via `ProcessRunner`)
    - Real `FileSystem` (recursive walk for `.jsonl` files using `node:fs/promises`)
    - Real local-day bounds (`startMs` = local midnight `00:00:00.000`, `endMs` = next midnight)
    - Timers: remote quota + config reload every `intervalSeconds * 1000`, local token scan every `LOCAL_REFRESH_SECONDS * 1000`, clock tick every `1000` ms (cleared in `finally`)
    - Signal & error handlers (`SIGINT`, `SIGTERM`, `uncaughtException`, `unhandledRejection`, renderer `render:error`, `handler:error`, `destroy`) restoring terminal cleanly.

- [ ] **Step 1: Implement `dot_config/tokens/ui.ts`**

Build a minimal, icon-forward, background-baked OpenTUI screen following `dot_config/grain/ui.ts` patterns (`ScrollBoxRenderable`, `BoxRenderable`, `TextRenderable`):
- Single-line header: glyph + `tokens`, live/refreshing glyph (`◌` when any harness is refreshing, `●` otherwise), last update age, optional non-fatal config warning (`⚠ ...`), and terse key hints (`r` refresh · `↑↓` select · `⏎` detail · `q` quit).
- Per-harness sections (no boxed borders or noisy prose):
  - Line 1: selection marker (`▸` / ` `), status glyph (`●` live, `◐` cached/stale, `◌` loading, `✕` error/missing, `?` unsupported), harness name, configured model(s) formatted via `formatModel`, and staleness/status note when non-live.
  - Primary quota rows (`5h`, `7d`): fixed-width label, `renderProgressBar(remainingPercent, barWidth)` (dynamically sized to `renderer.width`, stacking cleanly on `<80` cols), `NN%`, and reset countdown (`↻ 23m`).
  - Compact local token line when `localTokens` is present: `today <total> (in <in> · cache <cache> · out <out>)`.
  - Expanded detail block (when `state.expanded[h.name]` is true): secondary/all quota buckets (grouped by `bucket.group`), `plan` / `credits` if present, per-model today token breakdown, and full sanitized error/source detail.
- Keys: `↑`/`k`, `↓`/`j` move selection; `Enter`/`Space` toggle detail expansion; `r` calls `onRefresh()`; `PgUp`/`PgDn` scroll viewport; `q` and `Ctrl+C` call `onQuit()`.
- `cleanup()` removes `keypress` and `resize` listeners and calls `viewport.destroyRecursively()`.

- [ ] **Step 2: Implement `dot_config/tokens/main.ts`**

Wire all real adapters at the composition root. On each remote refresh cycle (including `r`), re-read `resolveConfigPath(process.env, homedir())` and call `parseConfig`: on success dispatch `configReload` and clear `configWarning`, then run `coordinator.refreshAll`; on failure dispatch `configWarning` with sanitized error and continue refreshing the prior harness list. Run an initial remote + local refresh immediately after mounting so the TUI opens instantly in loading state without blocking startup.

- [ ] **Step 3: Verify typecheck and non-TTY / `--help` execution**

Run:
```bash
bun run --cwd dot_config/tokens typecheck && bun test tests/tokens-*.test.ts && bun --no-install dot_config/tokens/main.ts --help
```
Expected: typecheck passes, all unit tests pass, `--help` prints usage and exits 0.

- [ ] **Step 4: Commit**

```bash
git add -- dot_config/tokens/ui.ts dot_config/tokens/main.ts
git commit -m "feat(tokens): add OpenTUI dashboard view and live composition root"
```

---

### Task 5: Chezmoi Packaging, Launcher, Ignore Rules, Dependency Verification, and QA Doc

**Files:**
- Create: `dot_local/bin/executable_tokens`
- Create: `run_onchange_after_install-tokens-dependencies.sh.tmpl`
- Create: `tests/tokens-cli.test.sh`
- Create: `docs/qa/tokens.md`
- Modify: `.gitignore`
- Modify: `.chezmoiignore`
- Modify: `tests/bun-project-dependencies.test.sh`

**Interfaces:**
- Consumes: `dot_config/tokens/main.ts`, `.chezmoitemplates/validate-machine-package-data.tmpl`, `.chezmoitemplates/ensure-bun.sh.tmpl`
- Produces: `~/.local/bin/tokens` launcher, chezmoi `run_onchange_` dependency installer, shell CLI test suite, and manual QA checklist.

- [ ] **Step 1: Write failing shell tests in `tests/tokens-cli.test.sh` and extend `tests/bun-project-dependencies.test.sh`**

Create `tests/tokens-cli.test.sh` testing (using `XDG_CONFIG_HOME="$source_dir/dot_config"`):
- `executable_tokens --help` exits 0 and mentions `--interval` without requiring a TTY.
- `executable_tokens --interval 0` exits nonzero with clear stderr.
- `executable_tokens` with non-TTY stdin/stdout (`</dev/null`) exits nonzero mentioning interactive terminal / TTY.
- Missing `bun` on PATH fails cleanly with stderr.
- Rendered `run_onchange_after_install-tokens-dependencies.sh.tmpl` skips install when `packagePolicy.deniedPrefixes` denies `@opentui/core` or `bun`, and when legacy `blocked_prefixes` denies `@opentui/core`.

Update `tests/bun-project-dependencies.test.sh` line `projects=(grain todoist)` -> `projects=(grain todoist tokens)`.

- [ ] **Step 2: Run shell tests to verify they fail**

Run: `bash tests/tokens-cli.test.sh; bash tests/bun-project-dependencies.test.sh`
Expected: FAIL because `executable_tokens` and `run_onchange_after_install-tokens-dependencies.sh.tmpl` do not exist yet.

- [ ] **Step 3: Create launcher, dependency installer, ignore entries, and QA doc**

- Create `dot_local/bin/executable_tokens` (following `dot_local/bin/executable_grain`: check `bun`, `$app/main.ts`, pass `--help`/`-h` through without checking `node_modules`, verify `$app/node_modules/@opentui/core`, `exec bun --no-install "$app/main.ts" "$@"`).
- Create `run_onchange_after_install-tokens-dependencies.sh.tmpl` (following `run_onchange_after_install-grain-dependencies.sh.tmpl`, checking `packagePolicy.deniedPrefixes` + `blocked_prefixes` against `"@opentui/core"` and `"bun"`, embedding sha256 sums of `dot_config/tokens/package.json` and `dot_config/tokens/bun.lock`, running `bun install --cwd "$HOME/.config/tokens" --frozen-lockfile`).
- Add `dot_config/tokens/node_modules/` to `.gitignore` and `.config/tokens/node_modules/` to `.chezmoiignore`.
- Create `docs/qa/tokens.md` documenting manual, discretionary QA checks (live verification against `agy usage --json`, `codex app-server` + local fallback, Claude OAuth + local logs, live `config.toml` edit reload, narrow/short terminal resize, keyboard navigation/detail toggle/refresh/quit cleanup, and separate Linux + macOS verification).

- [ ] **Step 4: Run all tests and check `chezmoi diff`**

Run:
```bash
bash tests/tokens-cli.test.sh && bash tests/bun-project-dependencies.test.sh && bun test tests/tokens-*.test.ts && bun run --cwd dot_config/tokens typecheck
```
Then run the full repository verification suite:
```bash
for test_file in tests/*.test.sh; do bash "$test_file"; done && bun test tests/*.test.ts
```
Expected: all shell and TypeScript tests PASS.

- [ ] **Step 5: Commit**

```bash
git add -- dot_local/bin/executable_tokens run_onchange_after_install-tokens-dependencies.sh.tmpl .gitignore .chezmoiignore tests/bun-project-dependencies.test.sh tests/tokens-cli.test.sh docs/qa/tokens.md
git commit -m "feat(tokens): package launcher, chezmoi dependency installer, and QA guide"
```
