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

# 1. --help exits 0 and mentions --interval without requiring a TTY.
help_out=$(XDG_CONFIG_HOME="$source_dir/dot_config" sh "$launcher" --help </dev/null 2>&1)
grep -Fq -- '--interval' <<<"$help_out" || fail "--help output missing --interval: $help_out"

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

# 6. --help mentions --record and TOKENS_HISTORY_DB.
grep -Fq -- '--record' <<<"$help_out" || fail "--help output missing --record: $help_out"
grep -Fq -- 'TOKENS_HISTORY_DB' <<<"$help_out" || fail "--help output missing TOKENS_HISTORY_DB: $help_out"

# 7. --record combined with --interval exits nonzero with clear stderr.
status=0
conflict_out=$(XDG_CONFIG_HOME="$source_dir/dot_config" sh "$launcher" --record --interval 10 </dev/null 2>&1) || status=$?
[ "$status" -ne 0 ] || fail "--record --interval 10 unexpectedly succeeded"
grep -Fq -- '--record' <<<"$conflict_out" || fail "conflict error missing --record: $conflict_out"

# 8. --record runs headless without TTY and without node_modules/@opentui/core.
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
