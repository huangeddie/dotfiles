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
