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
  expected=$(printf 'osc52=unset\nargc=3\narg=<--model>\narg=<opus>\narg=<%s>\n' "$prompt")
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

  for bad_case in unknown_flag extra_arg empty_prompt missing_config no_harnesses; do
    result=0
    case "$bad_case" in
      unknown_flag) a --unknown-flag >/dev/null 2>&1 || result=$? ;;
      extra_arg) a one two >/dev/null 2>&1 || result=$? ;;
      empty_prompt) a "" >/dev/null 2>&1 || result=$? ;;
      missing_config) AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/does-not-exist.toml" a >/dev/null 2>&1 || result=$? ;;
      no_harnesses) AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/none.toml" a >/dev/null 2>&1 || result=$? ;;
    esac
    [ "$result" -ne 0 ] || fail "case $bad_case unexpectedly succeeded"
  done

  [ ! -s "$FAKE_LOG" ] || fail "error case launched harness: $(cat "$FAKE_LOG")"
)

test_launches_available_harness_prints_stderr_notice_and_propagates_exit_code
test_preserves_complex_prompt_with_prompt_flag_and_positional
test_dry_run_and_help_write_stdout_without_launching_harness
test_pi_selection_preserves_rex_osc52_wrapper_without_leaking_env
test_errors_return_nonzero_without_launching
printf 'PASS: a shell function launching, prompts, dry-run, pi wrapper, and error handling\n'
