#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
test_dir=$(mktemp -d)
trap 'rm -rf "$test_dir"' EXIT
: >"$test_dir/empty.toml"

render() {
  chezmoi --config "$test_dir/empty.toml" --source "$source_dir" \
    --override-data "{\"chezmoi\":{\"os\":\"$1\"},\"machineRoles\":$2}" \
    execute-template -f "$source_dir/run_onchange_after_configure-hex.sh.tmpl" \
    >"$test_dir/$1.sh"
}

fail() { echo "$1" >&2; exit 1; }

# The fake rejects settings its platform lacks, as Hex's all-or-nothing apply does.
mkdir -p "$test_dir/home/.local/bin" "$test_dir/empty-home"
cat >"$test_dir/home/.local/bin/hex" <<'EOF'
#!/bin/sh
case "$1" in
  settings)
    if grep -q gnome_ && [ "$FAKE_OS" = darwin ]; then exit 1; fi ;;
  vocabulary)
    [ "$FAKE_VOCABULARY_EXIT" = 0 ] || exit "$FAKE_VOCABULARY_EXIT"
    echo "$*" >>"$FAKE_CALLS" ;;
esac
EOF
chmod +x "$test_dir/home/.local/bin/hex"

configure() {
  : >"$test_dir/calls"
  HOME="$test_dir/home" PATH=/usr/bin:/bin FAKE_OS=$1 FAKE_VOCABULARY_EXIT=$2 \
    FAKE_CALLS="$test_dir/calls" sh "$test_dir/$1.sh" 2>/dev/null
}

for os in linux darwin; do
  render "$os" '["base","personal"]'
  configure "$os" 0 || fail "$os: configuration failed"
  grep -Fq 'vocabulary add tailnet' "$test_dir/calls" || fail "$os: tailnet not added"
  configure "$os" 3 || fail "$os: a stopped Hex must not fail apply"
  if configure "$os" 1; then fail "$os: other vocabulary errors must fail apply"; fi
done

# Use the Linux render: the macOS one also searches the real Homebrew prefix.
HOME="$test_dir/empty-home" PATH=/usr/bin:/bin sh "$test_dir/linux.sh" 2>/dev/null ||
  fail "a missing hex command must not fail apply"

for os in linux darwin; do
  render "$os" '["base"]'
  [[ ! -s "$test_dir/$os.sh" ]] || fail "$os: configured Hex without the personal role"
done
