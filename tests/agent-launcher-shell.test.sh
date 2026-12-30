#!/usr/bin/env bash
# Deterministic shell tests for the a() function. Run with bash or zsh.
set -eu

repo_dir=$(cd "$(dirname "$0")/.." && pwd)
tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT

mkdir -p "$tmp_dir/bin" "$tmp_dir/configs" "$tmp_dir/state" "$tmp_dir/work/alpha" "$tmp_dir/work/beta"
ln -s "$tmp_dir/work/alpha" "$tmp_dir/work/alpha-link"

create_fake_harness() {
  local name="$1"
  cat > "$tmp_dir/bin/$name" <<'SH'
#!/bin/sh
if [ -n "${FAKE_LOG:-}" ]; then
  printf 'invoked=%s\n' "$0" >> "$FAKE_LOG"
fi
printf 'osc52=%s\n' "${PI_CLIPBOARD_OSC52-unset}"
printf 'argc=%s\n' "$#"
for arg in "$@"; do
  printf 'arg=<%s>\n' "$arg"
done
exit "${FAKE_HARNESS_EXIT:-0}"
SH
  chmod +x "$tmp_dir/bin/$name"
}

create_fake_harness fake-agy
create_fake_harness fake-claude
create_fake_harness pi

export PATH="$tmp_dir/bin:$PATH"
export XDG_CONFIG_HOME="$repo_dir/dot_config"
export AGENT_LAUNCHER_STATE_DIR="$tmp_dir/state"
unset AGENT_LAUNCHER_CONFIG REX_BLOCK REX_SESSION PI_CLIPBOARD_OSC52 FAKE_HARNESS_EXIT FAKE_LOG

. "$repo_dir/dot_bash_aliases"
if [ -n "${BASH_VERSION:-}" ]; then
  shopt -s expand_aliases
fi

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
typeset -f a >/dev/null || fail 'a shell function is missing'

cat > "$tmp_dir/configs/agy.toml" <<'TOML'
[harnesses.agy]
command = "fake-agy"
model_flag = "--model"
prompt_flag = "-i"
print_prompt_flag = "-p"
continue_flag = "-c"
models = ["gemini-4-neon-high"]

[harnesses.missing]
command = "missing-harness-not-on-path"
models = ["unused"]
TOML

cat > "$tmp_dir/configs/claude.toml" <<'TOML'
[harnesses.claude]
command = "fake-claude"
model_flag = "--model"
effort_flag = "--effort"
print_flag = "-p"
continue_flag = "-c"
models = [{ name = "opus", effort = "high" }]
TOML

cat > "$tmp_dir/configs/both.toml" <<'TOML'
[harnesses.agy]
command = "fake-agy"
model_flag = "--model"
prompt_flag = "-i"
print_prompt_flag = "-p"
continue_flag = "-c"
models = ["gemini-4-neon-high"]

[harnesses.claude]
command = "fake-claude"
model_flag = "--model"
effort_flag = "--effort"
print_flag = "-p"
continue_flag = "-c"
models = [{ name = "opus", effort = "high" }]
TOML

cat > "$tmp_dir/configs/pi.toml" <<'TOML'
[harnesses.pi]
command = "pi"
model_flag = "--model"
print_flag = "-p"
continue_flag = "-c"
models = ["openai-codex/gpt-6.3-astra"]
TOML

cat > "$tmp_dir/configs/none.toml" <<'TOML'
[harnesses.missing]
command = "missing-harness-not-on-path"
models = ["unused"]
TOML

cat > "$tmp_dir/configs/malformed.toml" <<'TOML'
[harnesses.broken
TOML

test_dispatch_aliases_keep_the_prompt_and_only_request_fast_mode_when_asked() (
  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/dispatch.toml"
  cat > "$AGENT_LAUNCHER_CONFIG" <<'TOML'
[harnesses.codex]
command = "fake-codex"
effort_flag = "--profile"
fast_profile = "high-fast"
print_flag = ["exec", "--skip-git-repo-check"]
models = [{ name = "test-model", effort = "high" }]
TOML
  create_fake_harness fake-codex
  normal="command: fake-codex --model test-model --profile high exec --skip-git-repo-check -- 'dispatch open'"
  fast="command: fake-codex --model test-model --profile high-fast exec --skip-git-repo-check -- 'dispatch open'"
  [ "$(ad --dry-run | tail -1)" = "$normal" ] || fail 'ad changed its default dispatch'
  [ "$(ad --fast --dry-run | tail -1)" = "$fast" ] || fail 'ad --fast did not request fast dispatch'
  [ "$(adf --dry-run | tail -1)" = "$fast" ] || fail 'adf did not request fast dispatch'
)

test_launches_available_harness_prints_stderr_notice_and_propagates_exit_code() (
  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/agy.toml"
  export FAKE_HARNESS_EXIT=7
  stdout_file="$tmp_dir/launch.out"
  stderr_file="$tmp_dir/launch.err"
  result=0
  a > "$stdout_file" 2> "$stderr_file" || result=$?
  [ "$result" = 7 ] || fail "expected exit 7, got $result"
  [ "$(cat "$stderr_file")" = "a: agy (gemini-4-neon-high)" ] || fail "unexpected stderr: $(cat "$stderr_file")"
  expected=$(printf 'osc52=unset\nargc=2\narg=<--model>\narg=<gemini-4-neon-high>\n')
  [ "$(cat "$stdout_file")" = "$expected" ] || fail "unexpected stdout: $(cat "$stdout_file")"
)

test_one_shot_and_interactive_prompts_preserve_complex_text_and_stdout_isolation() (
  prompt=$(printf -- "-fix 'this'\nline 2  ")

  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/agy.toml"
  stdout_file="$tmp_dir/oneshot-agy.out"
  stderr_file="$tmp_dir/oneshot-agy.err"
  a -- "$prompt" > "$stdout_file" 2> "$stderr_file"
  [ "$(cat "$stderr_file")" = "a: agy (gemini-4-neon-high)" ] || fail "unexpected one-shot agy stderr: $(cat "$stderr_file")"
  expected=$(printf 'osc52=unset\nargc=4\narg=<--model>\narg=<gemini-4-neon-high>\narg=<-p>\narg=<%s>\n' "$prompt")
  [ "$(cat "$stdout_file")" = "$expected" ] || fail "one-shot agy prompt mismatch: $(cat "$stdout_file")"

  actual=$(a -- "-c" 2>/dev/null)
  expected=$(printf 'osc52=unset\nargc=4\narg=<--model>\narg=<gemini-4-neon-high>\narg=<-p>\narg=<-c>\n')
  [ "$actual" = "$expected" ] || fail "one-shot leading-dash -c prompt mismatch: $actual"

  actual=$(a -i -- "$prompt" 2>/dev/null)
  expected=$(printf 'osc52=unset\nargc=4\narg=<--model>\narg=<gemini-4-neon-high>\narg=<-i>\narg=<%s>\n' "$prompt")
  [ "$actual" = "$expected" ] || fail "interactive agy prompt mismatch: $actual"

  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/claude.toml"
  actual=$(a -- "$prompt" 2>/dev/null)
  expected=$(printf 'osc52=unset\nargc=7\narg=<--model>\narg=<opus>\narg=<--effort>\narg=<high>\narg=<-p>\narg=<-->\narg=<%s>\n' "$prompt")
  [ "$actual" = "$expected" ] || fail "one-shot claude prompt mismatch: $actual"

  actual=$(a --interactive -- "$prompt" 2>/dev/null)
  expected=$(printf 'osc52=unset\nargc=6\narg=<--model>\narg=<opus>\narg=<--effort>\narg=<high>\narg=<-->\narg=<%s>\n' "$prompt")
  [ "$actual" = "$expected" ] || fail "interactive claude prompt mismatch: $actual"
)

test_continue_reuses_recorded_harness_across_symlinks_and_ignores_one_shot_and_dry_run() (
  export AGENT_LAUNCHER_STATE_DIR="$tmp_dir/state-continue"
  export FAKE_LOG="$tmp_dir/continue-invoked.log"
  : > "$FAKE_LOG"

  # Fresh directory has no recorded session: a -c must fail without launching.
  (
    cd "$tmp_dir/work/beta"
    export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/both.toml"
    stderr_file="$tmp_dir/continue-missing.err"
    result=0
    a -c >/dev/null 2>"$stderr_file" || result=$?
    [ "$result" = 1 ] || fail "expected exit 1 for unrecorded continue, got $result"
    case "$(cat "$stderr_file")" in
      *"a: no previous session recorded"*) ;;
      *) fail "unexpected unrecorded continue stderr: $(cat "$stderr_file")" ;;
    esac
  )
  [ ! -s "$FAKE_LOG" ] || fail "unrecorded continue launched harness: $(cat "$FAKE_LOG")"

  # Record an interactive claude session in work/alpha.
  (
    cd "$tmp_dir/work/alpha"
    export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/claude.toml"
    a >/dev/null 2>/dev/null
  )

  # A one-shot agy call in work/alpha must NOT overwrite the recorded claude session.
  (
    cd "$tmp_dir/work/alpha"
    export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/agy.toml"
    a "dispatch all open tasks" >/dev/null 2>/dev/null
  )

  # Continuing from a symlink pointing to work/alpha with both harnesses configured
  # must deterministically pick claude (opus high) with -c.
  (
    cd "$tmp_dir/work/alpha-link"
    export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/both.toml"

    dry_out=$(a --dry-run -c)
    case "$dry_out" in
      *"harness: claude"*"model: opus"*"effort: high"*"command: fake-claude --model opus --effort high -c"*) ;;
      *) fail "unexpected dry-run continue output: $dry_out" ;;
    esac

    actual=$(a -c 2>/dev/null)
    expected=$(printf 'osc52=unset\nargc=5\narg=<--model>\narg=<opus>\narg=<--effort>\narg=<high>\narg=<-c>\n')
    [ "$actual" = "$expected" ] || fail "continue interactive mismatch: $actual"

    actual=$(a -c "follow up" 2>/dev/null)
    expected=$(printf 'osc52=unset\nargc=8\narg=<--model>\narg=<opus>\narg=<--effort>\narg=<high>\narg=<-p>\narg=<-c>\narg=<-->\narg=<follow up>\n')
    [ "$actual" = "$expected" ] || fail "continue one-shot mismatch: $actual"

    actual=$(a -c -i "follow up" 2>/dev/null)
    expected=$(printf 'osc52=unset\nargc=7\narg=<--model>\narg=<opus>\narg=<--effort>\narg=<high>\narg=<-c>\narg=<-->\narg=<follow up>\n')
    [ "$actual" = "$expected" ] || fail "continue interactive-prompt mismatch: $actual"
  )
)

test_dry_run_and_help_write_stdout_without_launching_harness() (
  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/agy.toml"
  export FAKE_LOG="$tmp_dir/invoked.log"
  : > "$FAKE_LOG"

  dry_out=$(a --dry-run "read brief")
  case "$dry_out" in
    *"harness: agy"*"model: gemini-4-neon-high"*"command: fake-agy --model gemini-4-neon-high -p 'read brief'"*) ;;
    *) fail "unexpected one-shot dry-run output: $dry_out" ;;
  esac

  dry_interactive_out=$(a --dry-run -i "read brief")
  case "$dry_interactive_out" in
    *"harness: agy"*"model: gemini-4-neon-high"*"command: fake-agy --model gemini-4-neon-high -i 'read brief'"*) ;;
    *) fail "unexpected interactive dry-run output: $dry_interactive_out" ;;
  esac

  list_out=$(a --list)
  case "$list_out" in
    *"agy"*"gemini-4-neon-high"*"available"*"missing"*"unused"*"missing"*) ;;
    *) fail "unexpected list output: $list_out" ;;
  esac

  help_out=$(a --help)
  [ -n "$help_out" ] || fail "--help produced no stdout"

  [ ! -s "$FAKE_LOG" ] || fail "harness should not have been invoked: $(cat "$FAKE_LOG")"
)

test_pi_selection_preserves_rex_osc52_wrapper_without_leaking_env() (
  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/pi.toml"
  export REX_SESSION=session:test
  actual=$(a 2>/dev/null)
  expected=$(printf 'osc52=1\nargc=2\narg=<--model>\narg=<openai-codex/gpt-6.3-astra>\n')
  [ "$actual" = "$expected" ] || fail "pi wrapper was bypassed: $actual"
  [ "${PI_CLIPBOARD_OSC52-unset}" = unset ] || fail 'PI_CLIPBOARD_OSC52 leaked to parent shell'

  actual=$(a "dispatch all open tasks" 2>/dev/null)
  expected=$(printf 'osc52=1\nargc=5\narg=<--model>\narg=<openai-codex/gpt-6.3-astra>\narg=<-p>\narg=<-->\narg=<dispatch all open tasks>\n')
  [ "$actual" = "$expected" ] || fail "pi one-shot wrapper mismatch: $actual"
  [ "${PI_CLIPBOARD_OSC52-unset}" = unset ] || fail 'PI_CLIPBOARD_OSC52 leaked to parent shell after one-shot'
)

test_errors_return_nonzero_without_launching() (
  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/agy.toml"
  export FAKE_LOG="$tmp_dir/err-invoked.log"
  : > "$FAKE_LOG"

  assert_error() {
    local label="$1"
    local expected_exit="$2"
    local expected_pattern="$3"
    shift 3
    local stderr_file="$tmp_dir/${label}.err"
    local result=0
    "$@" >/dev/null 2>"$stderr_file" || result=$?
    [ "$result" = "$expected_exit" ] || fail "case $label expected exit $expected_exit, got $result (stderr: $(cat "$stderr_file"))"
    case "$(cat "$stderr_file")" in
      *"$expected_pattern"*) ;;
      *) fail "case $label stderr missing '$expected_pattern': $(cat "$stderr_file")" ;;
    esac
  }

  run_with_config() {
    (
      export AGENT_LAUNCHER_CONFIG="$1"
      a
    )
  }
  run_without_bun() {
    (
      export PATH="/usr/bin:/bin"
      a
    )
  }

  assert_error unknown_flag 2 "a: unknown option: --unknown-flag" a --unknown-flag
  assert_error interactive_no_prompt 2 "a: -i/--interactive requires a prompt argument" a -i
  assert_error interactive_long_no_prompt 2 "a: -i/--interactive requires a prompt argument" a --interactive
  assert_error continue_interactive_no_prompt 2 "a: -i/--interactive requires a prompt argument" a -c -i
  assert_error extra_arg 2 "a: expected at most one prompt argument" a one two
  assert_error empty_prompt 2 "a: prompt must not be empty" a ""
  assert_error missing_config 1 "a: could not read config" run_with_config "$tmp_dir/configs/does-not-exist.toml"
  assert_error malformed_toml 1 "a: Invalid TOML config" run_with_config "$tmp_dir/configs/malformed.toml"
  assert_error no_harnesses 1 "a: no configured agent harnesses found on PATH" run_with_config "$tmp_dir/configs/none.toml"
  assert_error missing_bun 127 "a: bun is required" run_without_bun

  [ ! -s "$FAKE_LOG" ] || fail "error case launched harness: $(cat "$FAKE_LOG")"
)

test_unwritable_state_dir_warns_without_blocking_interactive_launch() (
  not_a_dir="$tmp_dir/not-a-dir"
  : > "$not_a_dir"
  export AGENT_LAUNCHER_STATE_DIR="$not_a_dir"
  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/agy.toml"
  stdout_file="$tmp_dir/unwritable.out"
  stderr_file="$tmp_dir/unwritable.err"
  a > "$stdout_file" 2> "$stderr_file"
  expected=$(printf 'osc52=unset\nargc=2\narg=<--model>\narg=<gemini-4-neon-high>\n')
  [ "$(cat "$stdout_file")" = "$expected" ] || fail "unwritable state dir blocked launch: $(cat "$stdout_file")"
  case "$(cat "$stderr_file")" in
    *"a: warning: could not record session state:"*"a: agy (gemini-4-neon-high)"*) ;;
    *) fail "expected warning and launch notice on stderr, got: $(cat "$stderr_file")" ;;
  esac
)

test_dispatch_aliases_keep_the_prompt_and_only_request_fast_mode_when_asked
test_launches_available_harness_prints_stderr_notice_and_propagates_exit_code
test_one_shot_and_interactive_prompts_preserve_complex_text_and_stdout_isolation
test_continue_reuses_recorded_harness_across_symlinks_and_ignores_one_shot_and_dry_run
test_unwritable_state_dir_warns_without_blocking_interactive_launch
test_dry_run_and_help_write_stdout_without_launching_harness
test_pi_selection_preserves_rex_osc52_wrapper_without_leaking_env
test_errors_return_nonzero_without_launching
printf 'PASS: a shell function one-shot, interactive, continue, dry-run, pi wrapper, and error handling\n'
