#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
launcher="$source_dir/dot_local/bin/executable_tokens"
template="$source_dir/run_onchange_after_install-tokens-dependencies.sh.tmpl"
test_root=$(mktemp -d)
trap 'rm -rf "$test_root"' EXIT
empty_config="$test_root/empty-config.toml"
: >"$empty_config"

fail() {
  echo "$*" >&2
  exit 1
}

# 1. --help writes to stdout without requiring a TTY.
help_out=$(XDG_CONFIG_HOME="$source_dir/dot_config" sh "$launcher" --help </dev/null)
[ -n "$help_out" ] || fail "--help produced no stdout"

# 2. Invalid --interval exits nonzero with clear stderr.
status=0
err_out=$(XDG_CONFIG_HOME="$source_dir/dot_config" sh "$launcher" --interval 0 </dev/null 2>&1) || status=$?
[ "$status" -ne 0 ] || fail "--interval 0 unexpectedly succeeded"
grep -Fq -- '--interval' <<<"$err_out" || fail "--interval 0 error missing flag name: $err_out"

# 3. Non-TTY stdin/stdout exits nonzero mentioning interactive terminal / TTY.
status=0
tty_out=$(XDG_CONFIG_HOME="$source_dir/dot_config" sh "$launcher" </dev/null 2>&1) || status=$?
[ "$status" -ne 0 ] || fail "non-TTY launch unexpectedly succeeded"
grep -Eiq 'tty|interactive terminal' <<<"$tty_out" || fail "non-TTY error missing TTY hint: $tty_out"

# 4. Missing bun on PATH fails cleanly with stderr.
status=0
nobun_out=$(PATH="/usr/bin:/bin" XDG_CONFIG_HOME="$source_dir/dot_config" sh "$launcher" --help </dev/null 2>&1) || status=$?
if command -v bun >/dev/null 2>&1 && [[ "$(command -v bun)" != /usr/bin/* && "$(command -v bun)" != /bin/* ]]; then
  [ "$status" -ne 0 ] || fail "missing bun unexpectedly succeeded"
  grep -Fq 'bun' <<<"$nobun_out" || fail "missing bun error omitted bun: $nobun_out"
fi

# 5. Dependency installer template honors packagePolicy.deniedPrefixes and legacy blocked_prefixes.
render_installer() {
  local override=$1
  chezmoi --config "$empty_config" --source "$source_dir" --override-data "$override" \
    execute-template -f "$template"
}

denied_opentui=$(render_installer '{"chezmoi":{"os":"linux"},"machineRoles":["base"],"packagePolicy":{"deniedPrefixes":["@opentui/"]}}')
grep -Fq 'Skipping tokens dependencies: package policy denies @opentui/core.' <<<"$denied_opentui" ||
  fail "denied @opentui/ did not skip install: $denied_opentui"

denied_bun=$(render_installer '{"chezmoi":{"os":"linux"},"machineRoles":["base"],"packagePolicy":{"deniedPrefixes":["bun"]}}')
grep -Fq 'Skipping tokens dependencies: package policy denies bun.' <<<"$denied_bun" ||
  fail "denied bun did not skip install: $denied_bun"

legacy_blocked=$(render_installer '{"chezmoi":{"os":"linux"},"machineRoles":["base"],"blocked_prefixes":["@opentui/"]}')
grep -Fq 'Skipping tokens dependencies: package policy denies @opentui/core.' <<<"$legacy_blocked" ||
  fail "legacy blocked_prefixes did not skip install: $legacy_blocked"

# 6. --record combined with --interval exits nonzero with clear stderr.
status=0
conflict_out=$(XDG_CONFIG_HOME="$source_dir/dot_config" sh "$launcher" --record --interval 10 </dev/null 2>&1) || status=$?
[ "$status" -ne 0 ] || fail "--record --interval 10 unexpectedly succeeded"
grep -Fq -- '--record' <<<"$conflict_out" || fail "conflict error missing --record: $conflict_out"

# 7. --record runs headless without TTY and without node_modules/@opentui/core.
headless_xdg="$test_root/headless-xdg"
mkdir -p "$headless_xdg/tokens/collectors" "$headless_xdg/agent-launcher"
cp "$source_dir"/dot_config/tokens/*.ts "$headless_xdg/tokens/"
cp "$source_dir"/dot_config/tokens/collectors/*.ts "$headless_xdg/tokens/collectors/"
cp "$source_dir/dot_config/agent-launcher/select.ts" "$headless_xdg/agent-launcher/select.ts"
fake_cfg="$test_root/agent-config.toml"
cat >"$fake_cfg" <<'TOML'
[harnesses.mocktool]
command = "sh"
models = ["demo-1"]
TOML
history_db="$test_root/state/history.sqlite"
record_out=$(
  XDG_CONFIG_HOME="$headless_xdg" \
  AGENT_LAUNCHER_CONFIG="$fake_cfg" \
  TOKENS_HISTORY_DB="$history_db" \
  sh "$launcher" --record </dev/null 2>&1
)
grep -Fq 'mocktool' <<<"$record_out" || fail "--record output missing harness summary: $record_out"
[ -f "$history_db" ] || fail "--record did not create SQLite history DB at $history_db"

# 8. --backfill conflicts with --record and --interval.
status=0
bf_rec_out=$(XDG_CONFIG_HOME="$source_dir/dot_config" sh "$launcher" --backfill --record </dev/null 2>&1) || status=$?
[ "$status" -ne 0 ] || fail "--backfill --record unexpectedly succeeded"
grep -Fq -- '--backfill' <<<"$bf_rec_out" || fail "--backfill --record error missing flag: $bf_rec_out"

status=0
bf_int_out=$(XDG_CONFIG_HOME="$source_dir/dot_config" sh "$launcher" --backfill --interval 10 </dev/null 2>&1) || status=$?
[ "$status" -ne 0 ] || fail "--backfill --interval 10 unexpectedly succeeded"
grep -Fq -- '--backfill' <<<"$bf_int_out" || fail "--backfill --interval error missing flag: $bf_int_out"

# 9. --backfill runs headless without TTY and without node_modules/@opentui/core, and is idempotent.
fake_codex="$test_root/codex-home"
mkdir -p "$fake_codex/sessions/2026/12/26"
cat >"$fake_codex/sessions/2026/12/26/rollout.jsonl" <<'JSONL'
{"timestamp":"2026-12-26T02:30:00Z","type":"event_msg","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":{"used_percent":45,"window_minutes":300,"resets_at":1798261200}}}}
JSONL
bf_db="$test_root/state/backfill.sqlite"
bf_out_1=$(
  XDG_CONFIG_HOME="$headless_xdg" \
  CODEX_HOME="$fake_codex" \
  TOKENS_HISTORY_DB="$bf_db" \
  sh "$launcher" --backfill </dev/null 2>&1
)
grep -Fq '1 files' <<<"$bf_out_1" || fail "--backfill summary missing file count: $bf_out_1"
grep -Fq '1 windows' <<<"$bf_out_1" || fail "--backfill summary missing window count: $bf_out_1"
[ -f "$bf_db" ] || fail "--backfill did not create SQLite DB at $bf_db"
bf_out_2=$(
  XDG_CONFIG_HOME="$headless_xdg" \
  CODEX_HOME="$fake_codex" \
  TOKENS_HISTORY_DB="$bf_db" \
  sh "$launcher" --backfill </dev/null 2>&1
)
grep -Fq '1 windows' <<<"$bf_out_2" || fail "second --backfill run failed: $bf_out_2"

# 10. --export runs headless, imports local Codex logs, and prints a payload.
export_out=$(
  XDG_CONFIG_HOME="$headless_xdg" \
  CODEX_HOME="$fake_codex" \
  TOKENS_HISTORY_DB="$test_root/state/export.sqlite" \
  sh "$launcher" --export </dev/null
)
grep -Eq '^TOKENS-HISTORY:1:.+:END$' <<<"$export_out" || fail "--export printed no payload: $export_out"

# 11. --sync runs headless and has its own exit status when there is nothing to sync with.
fake_bin="$test_root/bin"
mkdir -p "$fake_bin"
cat >"$fake_bin/rex" <<'SH'
#!/bin/sh
case "$1" in
  whoami) echo '{"host_id":"local"}' ;;
  hosts) echo '{"hosts":[]}' ;;
  *) exit 1 ;;
esac
SH
chmod +x "$fake_bin/rex"
status=0
sync_out=$(
  PATH="$fake_bin:$PATH" \
  XDG_CONFIG_HOME="$headless_xdg" \
  CODEX_HOME="$fake_codex" \
  TOKENS_HISTORY_DB="$test_root/state/sync.sqlite" \
  sh "$launcher" --sync </dev/null 2>&1
) || status=$?
[ "$status" -eq 3 ] || fail "--sync without hosts exited $status, expected 3: $sync_out"
grep -Fq 'no other Rex hosts' <<<"$sync_out" || fail "--sync did not explain the missing hosts: $sync_out"

# 12. --harness and --if-older-than require --record, and unknown harnesses fail clearly.
status=0
harness_no_record=$(XDG_CONFIG_HOME="$source_dir/dot_config" sh "$launcher" --harness agy </dev/null 2>&1) || status=$?
[ "$status" -ne 0 ] || fail "--harness without --record unexpectedly succeeded"
grep -Fq -- '--harness' <<<"$harness_no_record" || fail "--harness error missing flag: $harness_no_record"

status=0
age_no_record=$(XDG_CONFIG_HOME="$source_dir/dot_config" sh "$launcher" --if-older-than 900 </dev/null 2>&1) || status=$?
[ "$status" -ne 0 ] || fail "--if-older-than without --record unexpectedly succeeded"
grep -Fq -- '--if-older-than' <<<"$age_no_record" || fail "--if-older-than error missing flag: $age_no_record"

# 13. --record --harness and --if-older-than run headless without @opentui/core and throttle 0%-used checks.
agy_log="$test_root/fake-agy.log"
: >"$agy_log"
cat >"$fake_bin/fake-agy" <<SH
#!/bin/sh
echo called >>"$agy_log"
printf '%s\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","name":"5h","window":"5h","remaining_fraction":1.0,"reset_time":"2099-01-01T05:00:00Z"}]}]}}}'
SH
chmod +x "$fake_bin/fake-agy"

throttled_cfg="$test_root/throttled-config.toml"
cat >"$throttled_cfg" <<'TOML'
[harnesses.agy]
command = "fake-agy"
models = ["gemini-4-neon-high"]

[harnesses.other]
command = "sh"
models = ["demo-1"]
TOML
throttled_db="$test_root/state/throttled.sqlite"

status=0
unknown_out=$(
  PATH="$fake_bin:$PATH" \
  XDG_CONFIG_HOME="$headless_xdg" \
  AGENT_LAUNCHER_CONFIG="$throttled_cfg" \
  TOKENS_HISTORY_DB="$throttled_db" \
  sh "$launcher" --record --harness does-not-exist </dev/null 2>&1
) || status=$?
[ "$status" -ne 0 ] || fail "--record --harness does-not-exist unexpectedly succeeded"
grep -Fq 'unknown harness' <<<"$unknown_out" || fail "unknown harness error missing detail: $unknown_out"

first_rec=$(
  PATH="$fake_bin:$PATH" \
  XDG_CONFIG_HOME="$headless_xdg" \
  AGENT_LAUNCHER_CONFIG="$throttled_cfg" \
  TOKENS_HISTORY_DB="$throttled_db" \
  sh "$launcher" --record --harness agy --if-older-than 900 </dev/null 2>&1
)
grep -Fq 'agy' <<<"$first_rec" || fail "first throttled --record missing agy output: $first_rec"
! grep -Fq 'other' <<<"$first_rec" || fail "--harness agy unexpectedly recorded other harness: $first_rec"
[ -f "$throttled_db" ] || fail "throttled --record did not create SQLite DB"
[ "$(wc -l <"$agy_log" | tr -d ' ')" = "1" ] || fail "expected 1 fake-agy call, got $(wc -l <"$agy_log")"

second_rec=$(
  PATH="$fake_bin:$PATH" \
  XDG_CONFIG_HOME="$headless_xdg" \
  AGENT_LAUNCHER_CONFIG="$throttled_cfg" \
  TOKENS_HISTORY_DB="$throttled_db" \
  sh "$launcher" --record --harness agy --if-older-than 900 </dev/null 2>&1
)
grep -Fq 'skipped' <<<"$second_rec" || fail "second throttled --record did not skip: $second_rec"
[ "$(wc -l <"$agy_log" | tr -d ' ')" = "1" ] || fail "throttled --record unexpectedly re-ran fake-agy"

forced_rec=$(
  PATH="$fake_bin:$PATH" \
  XDG_CONFIG_HOME="$headless_xdg" \
  AGENT_LAUNCHER_CONFIG="$throttled_cfg" \
  TOKENS_HISTORY_DB="$throttled_db" \
  sh "$launcher" --record --harness agy </dev/null 2>&1
)
grep -Fq 'agy' <<<"$forced_rec" || fail "plain --record --harness agy missing output: $forced_rec"
[ "$(wc -l <"$agy_log" | tr -d ' ')" = "2" ] || fail "plain --record --harness agy did not bypass throttle"
