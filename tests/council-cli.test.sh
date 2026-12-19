#!/usr/bin/env bash
# Deterministic CLI tests for dot_local/bin/executable_council.
set -eu

repo_dir=$(cd "$(dirname "$0")/.." && pwd)
tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT

mkdir -p "$tmp_dir/bin" "$tmp_dir/configs"

cat > "$tmp_dir/bin/fake-stdin" <<'SH'
#!/bin/sh
if [ -n "${FAKE_LOG:-}" ]; then printf 'stdin\n' >> "$FAKE_LOG"; fi
printf 'argv:'
for arg in "$@"; do printf ' <%s>' "$arg"; done
printf '\nstdin:<%s>\n' "$(cat)"
exit "${FAKE_STDIN_EXIT:-0}"
SH

cat > "$tmp_dir/bin/fake-arg" <<'SH'
#!/bin/sh
if [ -n "${FAKE_LOG:-}" ]; then printf 'arg\n' >> "$FAKE_LOG"; fi
printf 'argv:'
for arg in "$@"; do printf ' <%s>' "$arg"; done
printf '\n'
if [ -n "${FAKE_ARG_STDERR:-}" ]; then printf '%s\n' "$FAKE_ARG_STDERR" >&2; fi
exit "${FAKE_ARG_EXIT:-0}"
SH

cat > "$tmp_dir/bin/fake-flag" <<'SH'
#!/bin/sh
if [ -n "${FAKE_LOG:-}" ]; then printf 'flag\n' >> "$FAKE_LOG"; fi
printf 'argv:'
for arg in "$@"; do printf ' <%s>' "$arg"; done
printf '\n'
exit "${FAKE_FLAG_EXIT:-0}"
SH

cat > "$tmp_dir/bin/fake-slow" <<'SH'
#!/bin/sh
sleep 10 &
child_pid=$!
if [ -n "${SLOW_CHILD_PID_FILE:-}" ]; then
  printf '%s\n' "$child_pid" > "$SLOW_CHILD_PID_FILE"
fi
wait "$child_pid"
printf 'too late\n'
SH

chmod +x "$tmp_dir/bin/"fake-*

cat > "$tmp_dir/configs/mixed.toml" <<'TOML'
[providers.claude]
label = "Claude Opus"
command = "fake-stdin"
args = ["--print"]
prompt_mode = "stdin"

[providers.gemini]
label = "Gemini"
command = "fake-flag"
args = ["--mode", "plan"]
prompt_flag = "--print"

[providers.gpt]
label = "GPT"
command = "fake-arg"
args = ["--print"]
prompt_mode = "arg"

[providers.missing]
label = "Missing CLI"
command = "not-installed-council-cli"
args = []
TOML

cat > "$tmp_dir/configs/timeout.toml" <<'TOML'
[providers.fast]
label = "Fast"
command = "fake-arg"
args = ["--ok"]
prompt_mode = "arg"

[providers.slow]
label = "Slow"
command = "fake-slow"
args = []
prompt_mode = "stdin"
TOML

export PATH="$tmp_dir/bin:$PATH"
export XDG_CONFIG_HOME="$repo_dir/dot_config"
export COUNCIL_CONFIG="$tmp_dir/configs/mixed.toml"
unset FAKE_LOG FAKE_STDIN_EXIT FAKE_ARG_EXIT FAKE_ARG_STDERR FAKE_FLAG_EXIT

run_council() {
  sh "$repo_dir/dot_local/bin/executable_council" "$@"
}

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

test_help_exits_zero_without_spawning() (
  export FAKE_LOG="$tmp_dir/help.log"
  : > "$FAKE_LOG"
  out=$(run_council --help)
  case "$out" in
    *"Usage: council"*) ;;
    *) fail "unexpected --help output: $out" ;;
  esac
  [ ! -s "$FAKE_LOG" ] || fail "--help spawned providers"
)

test_list_reports_available_and_missing_providers() (
  out=$(run_council --list)
  case "$out" in
    *"claude"*"Claude Opus"*"available"*"missing"*"Missing CLI"*"missing"*) ;;
    *) fail "unexpected --list output: $out" ;;
  esac
)

test_dry_run_skips_missing_and_does_not_spawn() (
  export FAKE_LOG="$tmp_dir/dry.log"
  : > "$FAKE_LOG"
  out=$(run_council --dry-run --prompt "-check 'quotes'")
  case "$out" in
    *"Claude Opus (claude)"*"Gemini (gemini)"*"GPT (gpt)"*) ;;
    *) fail "missing available providers in --dry-run: $out" ;;
  esac
  case "$out" in
    *"Missing CLI"*) fail "--dry-run included missing provider: $out" ;;
  esac
  [ ! -s "$FAKE_LOG" ] || fail "--dry-run spawned providers"
)

test_parallel_run_via_stdin_and_prompt_file_delivers_tricky_prompt() (
  prompt_file="$tmp_dir/prompt.txt"
  printf -- "-review 'this'\nline 2" > "$prompt_file"

  out_stdin=$(run_council < "$prompt_file")
  case "$out_stdin" in
    *"## Claude Opus (claude)"*"Status: ok"*"stdin:<-review 'this'"*"line 2>"*) ;;
    *) fail "stdin delivery mismatch: $out_stdin" ;;
  esac
  case "$out_stdin" in
    *"## Gemini (gemini)"*"<--mode> <plan> <--print> <-review 'this'"*"line 2>"*) ;;
    *) fail "flag delivery mismatch: $out_stdin" ;;
  esac
  case "$out_stdin" in
    *"## GPT (gpt)"*"<--print> <--> <-review 'this'"*"line 2>"*) ;;
    *) fail "arg delivery mismatch: $out_stdin" ;;
  esac

  out_file=$(run_council --providers claude,gpt --prompt-file "$prompt_file")
  case "$out_file" in
    *"## Claude Opus (claude)"*"## GPT (gpt)"*) ;;
    *) fail "--providers/--prompt-file output mismatch: $out_file" ;;
  esac
  case "$out_file" in
    *"## Gemini (gemini)"*) fail "--providers included unselected gemini: $out_file" ;;
  esac
)

test_partial_failure_prints_all_sections_and_exits_one() (
  export FAKE_ARG_EXIT=3
  export FAKE_ARG_STDERR="gpt failed warning"
  out_file="$tmp_dir/partial.out"
  rc=0
  run_council --prompt "audit" > "$out_file" || rc=$?
  [ "$rc" = 1 ] || fail "expected exit 1 on partial failure, got $rc"
  out=$(cat "$out_file")
  case "$out" in
    *"## Claude Opus (claude)"*"Status: ok"*"## GPT (gpt)"*"Status: failed (exit 3)"*"gpt failed warning"*) ;;
    *) fail "partial failure report missing expected sections: $out" ;;
  esac
)

test_timeout_kills_slow_provider_preserves_sibling_and_exits_one() (
  export COUNCIL_CONFIG="$tmp_dir/configs/timeout.toml"
  export SLOW_CHILD_PID_FILE="$tmp_dir/slow-child.pid"
  out_file="$tmp_dir/timeout.out"
  start_s=$(date +%s)
  rc=0
  run_council --timeout 0.15 --prompt "audit" > "$out_file" || rc=$?
  elapsed_s=$(( $(date +%s) - start_s ))
  [ "$rc" = 1 ] || fail "expected exit 1 on timeout, got $rc"
  [ "$elapsed_s" -lt 4 ] || fail "timeout took too long (${elapsed_s}s); grandchild pipe likely leaked"
  [ -s "$SLOW_CHILD_PID_FILE" ] || fail "fake-slow did not record grandchild PID"
  child_pid=$(cat "$SLOW_CHILD_PID_FILE")
  if kill -0 "$child_pid" 2>/dev/null; then
    kill -9 "$child_pid" 2>/dev/null || true
    fail "timed-out provider left grandchild PID $child_pid alive"
  fi
  out=$(cat "$out_file")
  case "$out" in
    *"## Fast (fast)"*"Status: ok"*"## Slow (slow)"*"Status: timed out"*) ;;
    *) fail "timeout report mismatch: $out" ;;
  esac
)

test_empty_stdin_exits_two_without_spawning() (
  export FAKE_LOG="$tmp_dir/empty.log"
  : > "$FAKE_LOG"
  rc=0
  printf '   \n' | run_council >/dev/null 2>&1 || rc=$?
  [ "$rc" = 2 ] || fail "expected exit 2 on empty stdin, got $rc"
  [ ! -s "$FAKE_LOG" ] || fail "empty stdin spawned providers"
)

test_help_exits_zero_without_spawning
test_list_reports_available_and_missing_providers
test_dry_run_skips_missing_and_does_not_spawn
test_parallel_run_via_stdin_and_prompt_file_delivers_tricky_prompt
test_partial_failure_prints_all_sections_and_exits_one
test_timeout_kills_slow_provider_preserves_sibling_and_exits_one
test_empty_stdin_exits_two_without_spawning

printf 'PASS: council-cli.test.sh\n'
