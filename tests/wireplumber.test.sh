#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
test_root=$(mktemp -d)
trap 'rm -rf "$test_root"' EXIT
: >"$test_root/empty.toml"
rule="$test_root/home/.config/wireplumber/wireplumber.conf.d/51-analog-keep-awake.conf"
mkdir -p "$(dirname "$rule")"

apply_rule() {
  chezmoi --source "$source_dir" --destination "$test_root/home" \
    --config "$test_root/empty.toml" --persistent-state "$test_root/state.boltdb" \
    --no-tty --override-data "$1" apply "$rule"
}

# Removing gaming must delete an already deployed rule, not just ignore it.
apply_rule '{"chezmoi":{"os":"linux","osRelease":{"id":"ubuntu"}},"machineRoles":["base","gaming"]}'
grep -Fq 'node.name = "alsa_output.pci-0000_0d_00.4.analog-stereo"' "$rule"
grep -Fq 'session.suspend-timeout-seconds = 0' "$rule"
apply_rule '{"chezmoi":{"os":"linux","osRelease":{"id":"ubuntu"}},"machineRoles":["base","personal"]}'
[[ ! -e "$rule" ]]

apply_rule '{"chezmoi":{"os":"linux","osRelease":{"id":"debian"}},"machineRoles":["base","gaming"]}'
[[ ! -e "$rule" ]]
apply_rule '{"chezmoi":{"os":"darwin"},"machineRoles":["base","personal"]}'
[[ ! -e "$rule" ]]
