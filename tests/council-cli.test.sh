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

cat > "$tmp_dir/bin/fake-failing" <<'SH'
#!/bin/sh
if [ -n "${FAKE_LOG:-}" ]; then printf 'failing\n' >> "$FAKE_LOG"; fi
printf 'argv:'
for arg in "$@"; do printf ' <%s>' "$arg"; done
printf '\nstdin:<%s>\n' "$(cat)"
if [ -n "${FAKE_FAILING_STDERR:-}" ]; then printf '%s\n' "$FAKE_FAILING_STDERR" >&2; fi
exit "${FAKE_FAILING_EXIT:-0}"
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
[harnesses.claude]
command = "fake-stdin"
print_flag = "-p"
read_only_args = ["--plan"]
models = ["opus"]

[harnesses.agy]
command = "fake-flag"
print_prompt_flag = "-p"
read_only_args = ["--mode", "plan"]
models = ["gemini"]

[harnesses.codex]
command = "fake-failing"
print_flag = "exec"
read_only_args = ["--sandbox", "read-only"]
models = ["gpt"]

[harnesses.missing]
command = "not-installed-council-cli"
print_flag = "-p"
read_only_args = ["--plan"]
models = ["absent"]

[harnesses.writes]
command = "fake-stdin"
print_flag = "-p"
models = ["unsafe"]
TOML

cat > "$tmp_dir/configs/timeout.toml" <<'TOML'
[harnesses.fast]
command = "fake-flag"
print_prompt_flag = "-p"
read_only_args = ["--plan"]
models = ["quick"]

[harnesses.slow]
command = "fake-slow"
print_flag = "-p"
read_only_args = ["--plan"]
models = ["sluggish"]
TOML

cat > "$tmp_dir/configs/none.toml" <<'TOML'
[harnesses.writes]
command = "fake-stdin"
print_flag = "-p"
models = ["unsafe"]
TOML

export PATH="$tmp_dir/bin:$PATH"
export XDG_CONFIG_HOME="$repo_dir/dot_config"
export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/mixed.toml"
unset FAKE_LOG FAKE_STDIN_EXIT FAKE_FAILING_EXIT FAKE_FAILING_STDERR FAKE_FLAG_EXIT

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
    *"claude"*"opus"*"available"*"missing"*"absent"*"missing"*) ;;
    *) fail "unexpected --list output: $out" ;;
  esac
  case "$out" in
    *unsafe*) fail "--list included a harness without read_only_args: $out" ;;
  esac
)

test_dry_run_skips_missing_and_does_not_spawn() (
  export FAKE_LOG="$tmp_dir/dry.log"
  : > "$FAKE_LOG"
  out=$(run_council --dry-run --prompt "-check 'quotes'")
  case "$out" in
    *"opus (claude)"*"gemini (agy)"*"gpt (codex)"*) ;;
    *) fail "missing available providers in --dry-run: $out" ;;
  esac
  case "$out" in
    *absent*) fail "--dry-run included missing provider: $out" ;;
  esac
  [ ! -s "$FAKE_LOG" ] || fail "--dry-run spawned providers"
)

test_parallel_run_via_stdin_and_prompt_file_delivers_tricky_prompt() (
  prompt_file="$tmp_dir/prompt.txt"
  printf -- "-review 'this'\nline 2" > "$prompt_file"

  out_stdin=$(run_council < "$prompt_file")
  case "$out_stdin" in
    *"## opus (claude)"*"Status: ok"*"stdin:<-review 'this'"*"line 2>"*) ;;
    *) fail "stdin delivery mismatch: $out_stdin" ;;
  esac
  case "$out_stdin" in
    *"## gemini (agy)"*"<--mode> <plan> <-p> <-review 'this'"*"line 2>"*) ;;
    *) fail "flag delivery mismatch: $out_stdin" ;;
  esac
  case "$out_stdin" in
    *"## gpt (codex)"*"<exec> <--sandbox> <read-only>"*"stdin:<-review 'this'"*"line 2>"*) ;;
    *) fail "subcommand delivery mismatch: $out_stdin" ;;
  esac

  out_file=$(run_council --providers claude,codex --prompt-file "$prompt_file")
  case "$out_file" in
    *"## opus (claude)"*"## gpt (codex)"*) ;;
    *) fail "--providers/--prompt-file output mismatch: $out_file" ;;
  esac
  case "$out_file" in
    *"## gemini (agy)"*) fail "--providers included unselected agy: $out_file" ;;
  esac
)

test_partial_failure_prints_all_sections_and_exits_one() (
  export FAKE_FAILING_EXIT=3
  export FAKE_FAILING_STDERR="codex failed warning"
  out_file="$tmp_dir/partial.out"
  rc=0
  run_council --prompt "audit" > "$out_file" || rc=$?
  [ "$rc" = 1 ] || fail "expected exit 1 on partial failure, got $rc"
  out=$(cat "$out_file")
  case "$out" in
    *"## opus (claude)"*"Status: ok"*"## gpt (codex)"*"Status: failed (exit 3)"*"codex failed warning"*) ;;
    *) fail "partial failure report missing expected sections: $out" ;;
  esac
)

test_timeout_kills_slow_provider_preserves_sibling_and_exits_one() (
  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/timeout.toml"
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
    *"## quick (fast)"*"Status: ok"*"## sluggish (slow)"*"Status: timed out"*) ;;
    *) fail "timeout report mismatch: $out" ;;
  esac
)

test_refuses_to_run_without_a_read_only_harness() (
  export AGENT_LAUNCHER_CONFIG="$tmp_dir/configs/none.toml"
  export FAKE_LOG="$tmp_dir/none.log"
  : > "$FAKE_LOG"
  rc=0
  err=$(run_council --prompt "audit" 2>&1) || rc=$?
  [ "$rc" = 1 ] || fail "expected exit 1 without read-only harnesses, got $rc"
  case "$err" in
    *"has read_only_args"*) ;;
    *) fail "unexpected error without read-only harnesses: $err" ;;
  esac
  [ ! -s "$FAKE_LOG" ] || fail "spawned a harness without read_only_args"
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
test_refuses_to_run_without_a_read_only_harness
test_empty_stdin_exits_two_without_spawning

printf 'PASS: council-cli.test.sh\n'
