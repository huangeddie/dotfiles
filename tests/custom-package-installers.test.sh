#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
test_root=$(mktemp -d)
trap 'rm -rf "$test_root"' EXIT
empty_config="$test_root/empty-config.toml"
: >"$empty_config"

synthetic_template="$test_root/synthetic.tmpl"
cat >"$synthetic_template" <<'TMPL'
#!/usr/bin/env bash
set -euo pipefail
{{ template "install-custom-packages.sh.tmpl" (list
  (dict "name" "prepared tool" "executable" "prepared-tool" "setup" "export PATH=\"$SYNTHETIC_BIN:$PATH\"" "install" "echo unexpected >>\"$INSTALL_LOG\"")
  (dict "name" "missing tool" "executable" "chezmoi-test-missing-custom-tool" "install" "echo installed-missing >>\"$INSTALL_LOG\"")
  (dict "name" "failing tool" "executable" "chezmoi-test-failing-custom-tool" "install" "echo before-failure >>\"$INSTALL_LOG\"\nfalse")
  (dict "name" "later tool" "executable" "chezmoi-test-later-custom-tool" "install" "echo after-failure >>\"$INSTALL_LOG\"")
) }}
TMPL

synthetic_script="$test_root/synthetic.sh"
chezmoi --config "$empty_config" --source "$source_dir" execute-template \
  -f "$synthetic_template" >"$synthetic_script"
bash -n "$synthetic_script"

synthetic_bin="$test_root/synthetic-bin"
mkdir -p "$synthetic_bin" "$test_root/home" "$test_root/config" "$test_root/guards"
for executable in curl wget; do
  printf '#!/bin/sh\necho "network forbidden in unit tests" >&2\nexit 97\n' >"$test_root/guards/$executable"
  chmod +x "$test_root/guards/$executable"
done
cat >"$synthetic_bin/prepared-tool" <<'SH'
#!/usr/bin/env sh
exit 0
SH
chmod +x "$synthetic_bin/prepared-tool"

install_log="$test_root/install.log"
: >"$install_log"
if SYNTHETIC_BIN="$synthetic_bin" \
  INSTALL_LOG="$install_log" \
  HOME="$test_root/home" XDG_CONFIG_HOME="$test_root/config" \
  PATH="$test_root/guards:/usr/bin:/bin" \
  bash "$synthetic_script"; then
  echo "failed installer did not stop the generated script" >&2
  exit 1
fi
printf '%s\n' installed-missing before-failure \
  >"$test_root/expected-install.log"
diff -u "$test_root/expected-install.log" "$install_log"

# Rex jobs don't source .bashrc. Exercise the catalog recipes with a bare PATH
# both before and after installation, without reaching the network.
profile_bin="$test_root/profile-bin"
mkdir -p "$profile_bin"
for cmd in sh bash chmod; do ln -s "$(command -v "$cmd")" "$profile_bin/$cmd"; done
cat >"$profile_bin/curl" <<'SH'
#!/bin/sh
: > "$HOME/download"
case "$*" in
  *bun.com/install*)
    # Bun adds PATH to the profile only if it can't find its new executable.
    echo ': > "$HOME/.bun/bin/bun"
chmod +x "$HOME/.bun/bin/bun"
command -v bun >/dev/null || echo bun >> "$HOME/.bash_profile"' ;;
  *sh.rustup.rs*)
    echo 'case " $* " in *" --no-modify-path "*) ;; *) echo cargo >> "$HOME/.bash_profile" ;; esac' ;;
  *) exit 97 ;;
esac
SH
chmod +x "$profile_bin/curl"

run_recipe() {
  env -i HOME="$profile_home" PATH="$profile_bin" \
    /bin/bash -eo pipefail "$profile_home/install.sh" >/dev/null
}

for pair in linux.bun linux.cargo darwin.cargo; do
  tool=${pair#*.}
  profile_home="$test_root/$pair"
  mkdir -p "$profile_home/.$tool/bin"
  recipe=".packages.$tool.install.${pair%.*}.custom"
  chezmoi --config "$empty_config" --source "$source_dir" execute-template \
    "{{ template \"install-custom-packages.sh.tmpl\" (list (set $recipe \"name\" \"$tool\")) }}" >"$profile_home/install.sh"
  touch "$profile_home/.$tool/bin/$tool"
  chmod +x "$profile_home/.$tool/bin/$tool"
  run_recipe
  if [[ -e "$profile_home/download" ]]; then
    echo "$pair reinstalled an existing user-local tool" >&2
    exit 1
  fi
  rm "$profile_home/.$tool/bin/$tool"
  run_recipe
  if [[ ! -e "$profile_home/download" ]]; then
    echo "$pair skipped a missing tool" >&2
    exit 1
  fi
  if [[ -e "$profile_home/.bash_profile" ]]; then
    echo "$pair modified a managed shell profile on first install" >&2
    exit 1
  fi
done

metadata_template="$test_root/metadata.tmpl"
cat >"$metadata_template" <<'TMPL'
#!/usr/bin/env bash
set -euo pipefail
{{ template "install-custom-packages.sh.tmpl" (list
  (dict "name" "O'Reilly $(touch \"$METADATA_MARKER\")\ntouch \"$METADATA_MARKER\"" "executable" "chezmoi-test-metadata-tool" "install" ":")
) }}
TMPL
metadata_script="$test_root/metadata.sh"
chezmoi --config "$empty_config" --source "$source_dir" execute-template \
  -f "$metadata_template" >"$metadata_script"
bash -n "$metadata_script"
metadata_marker="$test_root/metadata-expanded"
METADATA_MARKER="$metadata_marker" HOME="$test_root/home" XDG_CONFIG_HOME="$test_root/config" \
  PATH="$test_root/guards:/usr/bin:/bin" \
  bash "$metadata_script" >/dev/null
if [[ -e "$metadata_marker" ]]; then
  echo "custom installer metadata was evaluated as shell" >&2
  exit 1
fi

assert_invalid() {
  local case_name=$1
  local expected_error=$2
  local template=$3
  local template_file="$test_root/$case_name.tmpl"

  printf '%s\n' "$template" >"$template_file"
  if chezmoi --config "$empty_config" --source "$source_dir" execute-template \
    -f "$template_file" \
    >"$test_root/$case_name.out" \
    2>"$test_root/$case_name.err"; then
    echo "renderer accepted invalid custom installer case: $case_name" >&2
    exit 1
  fi
  grep -Fq "$expected_error" "$test_root/$case_name.err"
}

assert_invalid \
  map-container \
  'custom installers: declaration must be a list' \
  '{{ template "install-custom-packages.sh.tmpl" (dict "invalid" (dict "name" "invalid" "executable" "invalid" "install" ":")) }}'
assert_invalid \
  null-container \
  'custom installers: declaration must be a list' \
  '{{ template "install-custom-packages.sh.tmpl" ("null" | fromJson) }}'
assert_invalid \
  non-map \
  'custom installer 0: entry must be a map' \
  '{{ template "install-custom-packages.sh.tmpl" (list "invalid") }}'
assert_invalid \
  missing-name \
  'custom installer 0: name must not be empty' \
  '{{ template "install-custom-packages.sh.tmpl" (list (dict "executable" "invalid" "install" ":")) }}'
assert_invalid \
  name-type \
  'custom installer 0: name must be a string' \
  '{{ template "install-custom-packages.sh.tmpl" (list (dict "name" true "executable" "invalid" "install" ":")) }}'
assert_invalid \
  executable-type \
  'custom installer 0: executable must be a string' \
  '{{ template "install-custom-packages.sh.tmpl" (list (dict "name" "invalid" "executable" true "install" ":")) }}'
assert_invalid \
  empty-executable \
  'custom installer 0: executable must not be empty' \
  '{{ template "install-custom-packages.sh.tmpl" (list (dict "name" "invalid" "executable" "   " "install" ":")) }}'
assert_invalid \
  unsafe-executable \
  'custom installer 0: executable must be a command name' \
  '{{ template "install-custom-packages.sh.tmpl" (list (dict "name" "invalid" "executable" "bad;command" "install" ":")) }}'
assert_invalid \
  setup-type \
  'custom installer 0: setup must be a string' \
  '{{ template "install-custom-packages.sh.tmpl" (list (dict "name" "invalid" "executable" "invalid" "setup" true "install" ":")) }}'
assert_invalid \
  install-type \
  'custom installer 0: install must be a string' \
  '{{ template "install-custom-packages.sh.tmpl" (list (dict "name" "invalid" "executable" "invalid" "install" true)) }}'
assert_invalid \
  missing-install \
  'custom installer 0: install must not be empty' \
  '{{ template "install-custom-packages.sh.tmpl" (list (dict "name" "invalid" "executable" "invalid")) }}'

blocked_test_template="$test_root/blocked.tmpl"
cat >"$blocked_test_template" <<'TMPL'
#!/usr/bin/env bash
set -euo pipefail
{{ template "install-custom-packages.sh.tmpl" (dict
  "custom" (list
    (dict "name" "tailscale" "executable" "tailscale" "install" "echo tailscale-install >>\"$INSTALL_LOG\"")
    (dict "name" "allowed tool" "executable" "chezmoi-test-allowed-tool" "install" "echo allowed-install >>\"$INSTALL_LOG\"")
  )
  "denied_prefixes" (list "tailscale")
) }}
TMPL
blocked_test_script="$test_root/blocked.sh"
chezmoi --config "$empty_config" --source "$source_dir" execute-template \
  -f "$blocked_test_template" >"$blocked_test_script"
bash -n "$blocked_test_script"

if grep -Fq 'echo tailscale-install' "$blocked_test_script"; then
  echo "denied custom installer was rendered" >&2
  exit 1
fi
if ! grep -Fq 'echo allowed-install' "$blocked_test_script"; then
  echo "allowed custom installer was not rendered" >&2
  exit 1
fi

legacy_map_template="$test_root/legacy-map.tmpl"
cat >"$legacy_map_template" <<'TMPL'
#!/usr/bin/env bash
set -euo pipefail
{{ template "install-custom-packages.sh.tmpl" (dict
  "custom" (list
    (dict "name" "new-denied" "executable" "chezmoi-test-new-denied" "install" "echo new-denied >>\"$INSTALL_LOG\"")
    (dict "name" "legacy-denied" "executable" "chezmoi-test-legacy-denied" "install" "echo legacy-denied >>\"$INSTALL_LOG\"")
    (dict "name" "shared-denied" "executable" "chezmoi-test-shared-denied" "install" "echo shared-denied >>\"$INSTALL_LOG\"")
    (dict "name" "allowed" "executable" "chezmoi-test-allowed" "install" "echo allowed >>\"$INSTALL_LOG\"")
  )
  "denied_prefixes" (list "new-denied" "shared-denied")
  "blocked_prefixes" (list "legacy-denied" "shared-denied")
) }}
TMPL
legacy_map_script="$test_root/legacy-map.sh"
chezmoi --config "$empty_config" --source "$source_dir" execute-template \
  -f "$legacy_map_template" >"$legacy_map_script"
bash -n "$legacy_map_script"
if grep -Fq 'echo new-denied' "$legacy_map_script" ||
  grep -Fq 'echo legacy-denied' "$legacy_map_script" ||
  grep -Fq 'echo shared-denied' "$legacy_map_script"; then
  echo "custom installer map denial union rendered a denied installer" >&2
  exit 1
fi
if [[ $(grep -Fxc "echo '🚫 Skipping shared-denied (denied prefix)'" "$legacy_map_script") -ne 1 ]]; then
  echo "custom installer map denial union did not deduplicate legacy denial" >&2
  exit 1
fi
if ! grep -Fq 'echo allowed' "$legacy_map_script"; then
  echo "custom installer map denial union suppressed an allowed installer" >&2
  exit 1
fi

# Installers such as Hex refuse a group- or world-writable ~/.local/bin, and
# Ubuntu's default umask (0002) creates one. Custom installers must run with
# umask 022 against a ~/.local/bin without group/world write permission.
permissions_template="$test_root/permissions.tmpl"
cat >"$permissions_template" <<'TMPL'
#!/usr/bin/env bash
set -euo pipefail
{{ template "install-custom-packages.sh.tmpl" (list
  (dict "name" "probe" "executable" "chezmoi-test-permissions-probe" "install" "umask >>\"$INSTALL_LOG\"\npython3 -c 'import os, sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' \"$HOME/.local/bin\" >>\"$INSTALL_LOG\"")
) }}
TMPL
permissions_script="$test_root/permissions.sh"
chezmoi --config "$empty_config" --source "$source_dir" execute-template \
  -f "$permissions_template" >"$permissions_script"
bash -n "$permissions_script"
permissions_home="$test_root/permissions-home"
mkdir -p "$permissions_home/.local/bin"
chmod 777 "$permissions_home/.local/bin"
permissions_log="$test_root/permissions.log"
(umask 0002 && HOME="$permissions_home" INSTALL_LOG="$permissions_log" bash "$permissions_script")
if [[ "$(cat "$permissions_log")" != $'0022\n0o755' ]]; then
  echo "custom installers did not run with umask 022 and a 755 ~/.local/bin:" >&2
  cat "$permissions_log" >&2
  exit 1
fi
