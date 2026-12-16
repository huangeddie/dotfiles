#!/usr/bin/env bash
# Deterministic shell tests for the a() function. Run with bash or zsh.
set -eu

repo_dir=$(cd "$(dirname "$0")/.." && pwd)
tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT

mkdir -p "$tmp_dir/bin" "$tmp_dir/configs"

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
unset AGENT_LAUNCHER_CONFIG HERDR_ENV REX_BLOCK REX_SESSION PI_CLIPBOARD_OSC52 FAKE_HARNESS_EXIT FAKE_LOG

. "$repo_dir/dot_bash_aliases"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
typeset -f a >/dev/null || fail 'a shell function is missing'

cat > "$tmp_dir/configs/agy.toml" <<'TOML'
[harnesses.agy]
command = "fake-agy"
model_flag = "--model"
prompt_flag = "-i"
models = ["gemini-4-neon-high"]

[harnesses.missing]
command = "missing-harness-not-on-path"
models = ["unused"]
TOML

cat > "$tmp_dir/configs/claude.toml" <<'TOML'
[harnesses.claude]
command = "fake-claude"
model_flag = "--model"
models = ["opus"]
TOML

cat > "$tmp_dir/configs/pi.toml" <<'TOML'
[harnesses.pi]
command = "pi"
model_flag = "--model"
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

test_preserves_complex_prompt_with_prompt_flag_and_positional() (
  prompt=$(printf -- "-fix 'this'\nline 2  ")

  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/agy.toml"
  actual=$(a -- "$prompt" 2>/dev/null)
  expected=$(printf 'osc52=unset\nargc=4\narg=<--model>\narg=<gemini-4-neon-high>\narg=<-i>\narg=<%s>\n' "$prompt")
  [ "$actual" = "$expected" ] || fail "flagged prompt mismatch: $actual"

  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/claude.toml"
  actual=$(a -- "$prompt" 2>/dev/null)
  expected=$(printf 'osc52=unset\nargc=4\narg=<--model>\narg=<opus>\narg=<-->\narg=<%s>\n' "$prompt")
  [ "$actual" = "$expected" ] || fail "positional prompt mismatch: $actual"
)

test_dry_run_and_help_write_stdout_without_launching_harness() (
  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/agy.toml"
  export FAKE_LOG="$tmp_dir/invoked.log"
  : > "$FAKE_LOG"

  dry_out=$(a --dry-run "read brief")
  case "$dry_out" in
    *"harness: agy"*"model: gemini-4-neon-high"*"command: fake-agy --model gemini-4-neon-high -i 'read brief'"*) ;;
    *) fail "unexpected dry-run output: $dry_out" ;;
  esac

  help_out=$(a --help)
  case "$help_out" in
    *"Usage: a"*) ;;
    *) fail "unexpected help output: $help_out" ;;
  esac

  [ ! -s "$FAKE_LOG" ] || fail "harness should not have been invoked: $(cat "$FAKE_LOG")"
)

test_pi_selection_preserves_rex_osc52_wrapper_without_leaking_env() (
  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/pi.toml"
  export REX_SESSION=session:test
  actual=$(a 2>/dev/null)
  expected=$(printf 'osc52=1\nargc=2\narg=<--model>\narg=<openai-codex/gpt-6.3-astra>\n')
  [ "$actual" = "$expected" ] || fail "pi wrapper was bypassed: $actual"
  [ "${PI_CLIPBOARD_OSC52-unset}" = unset ] || fail 'PI_CLIPBOARD_OSC52 leaked to parent shell'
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
  assert_error extra_arg 2 "a: expected at most one prompt argument" a one two
  assert_error empty_prompt 2 "a: prompt must not be empty" a ""
  assert_error missing_config 1 "a: could not read config" run_with_config "$tmp_dir/configs/does-not-exist.toml"
  assert_error malformed_toml 1 "a: Invalid TOML config" run_with_config "$tmp_dir/configs/malformed.toml"
  assert_error no_harnesses 1 "a: no configured agent harnesses found on PATH" run_with_config "$tmp_dir/configs/none.toml"
  assert_error missing_bun 127 "a: bun is required" run_without_bun

  [ ! -s "$FAKE_LOG" ] || fail "error case launched harness: $(cat "$FAKE_LOG")"
)

test_launches_available_harness_prints_stderr_notice_and_propagates_exit_code
test_preserves_complex_prompt_with_prompt_flag_and_positional
test_dry_run_and_help_write_stdout_without_launching_harness
test_pi_selection_preserves_rex_osc52_wrapper_without_leaking_env
test_errors_return_nonzero_without_launching
printf 'PASS: a shell function launching, prompts, dry-run, pi wrapper, and error handling\n'
