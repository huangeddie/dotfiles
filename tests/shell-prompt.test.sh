#!/usr/bin/env bash
set -eu

repo_dir=$(cd "$(dirname "$0")/.." && pwd)
tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT

# Fake external tools invoked by dot_bashrc so tests stay fast and isolated.
mkdir -p "$tmp_dir/bin" "$tmp_dir/home"
cat > "$tmp_dir/bin/zoxide" <<'SH'
#!/bin/sh
exit 0
SH
cat > "$tmp_dir/bin/mise" <<'SH'
#!/bin/sh
exit 0
SH
chmod +x "$tmp_dir/bin/zoxide" "$tmp_dir/bin/mise"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

run_zsh_ps1() {
  local term="$1"
  local colorterm="$2"
  env -i HOME="$tmp_dir/home" PATH="$tmp_dir/bin:/usr/bin:/bin" \
    TERM="$term" ${colorterm:+COLORTERM="$colorterm"} \
    zsh -f -i -c "source '$repo_dir/dot_bashrc'; printf '%s\n%s\n%s\n' \"\$PS1\" \"\${_color_prompt-unset}\" \"\$(print -P \"\$PS1\")\"" 2>/dev/null
}

run_bash_ps1() {
  local term="$1"
  local colorterm="$2"
  env -i HOME="$tmp_dir/home" PATH="$tmp_dir/bin:/usr/bin:/bin" \
    TERM="$term" ${colorterm:+COLORTERM="$colorterm"} \
    bash --norc --noprofile -i -c "source '$repo_dir/dot_bashrc'; printf '%s\n%s\n' \"\$PS1\" \"\${_color_prompt-unset}\"" 2>/dev/null
}

test_bash_color_terminal_sets_green_and_blue_prompt() {
  local output ps1 leaked
  output=$(run_bash_ps1 xterm-256color truecolor)
  ps1=$(printf '%s\n' "$output" | sed -n '1p')
  leaked=$(printf '%s\n' "$output" | sed -n '2p')
  case "$ps1" in
    *'01;32m'*'01;34m'*) ;;
    *) fail "expected green and blue ANSI escapes in bash PS1, got: $ps1" ;;
  esac
  [ "$leaked" = unset ] || fail "_color_prompt leaked into bash environment: $leaked"
}

test_bash_dumb_terminal_sets_uncolored_prompt_even_with_colorterm() {
  local output ps1
  output=$(run_bash_ps1 dumb truecolor)
  ps1=$(printf '%s\n' "$output" | sed -n '1p')
  case "$ps1" in
    *'033['*|*$'\033['*) fail "expected uncolored bash PS1 for TERM=dumb, got: $ps1" ;;
  esac
  case "$ps1" in
    *'\u@\h'*'\w'*) ;;
    *) fail "expected user@host and cwd in uncolored bash PS1, got: $ps1" ;;
  esac
}

test_zsh_color_terminal_sets_green_and_blue_prompt() {
  local output ps1 leaked rendered
  output=$(run_zsh_ps1 xterm-256color truecolor)
  ps1=$(printf '%s\n' "$output" | sed -n '1p')
  leaked=$(printf '%s\n' "$output" | sed -n '2p')
  rendered=$(printf '%s\n' "$output" | sed -n '3p')
  case "$ps1" in
    *'%F{green}'*'%F{blue}'*) ;;
    *) fail "expected green and blue prompt escapes in zsh PS1, got: $ps1" ;;
  esac
  case "$rendered" in
    *$'\033[32m'*$'\033[34m'*) ;;
    *) fail "expected rendered zsh prompt to emit green and blue ANSI codes" ;;
  esac
  [ "$leaked" = unset ] || fail "_color_prompt leaked into zsh environment: $leaked"
}

test_zsh_unknown_terminfo_with_colorterm_enables_color_prompt() {
  local output ps1
  output=$(run_zsh_ps1 xterm-rex truecolor)
  ps1=$(printf '%s\n' "$output" | sed -n '1p')
  case "$ps1" in
    *'%F{green}'*'%F{blue}'*) ;;
    *) fail "expected colored zsh PS1 for TERM=xterm-rex with COLORTERM, got: $ps1" ;;
  esac
}

test_zsh_dumb_terminal_sets_uncolored_prompt_even_with_colorterm() {
  local output ps1 rendered
  output=$(run_zsh_ps1 dumb truecolor)
  ps1=$(printf '%s\n' "$output" | sed -n '1p')
  rendered=$(printf '%s\n' "$output" | sed -n '3p')
  case "$ps1" in
    *'%F{'*) fail "expected uncolored zsh PS1 for TERM=dumb, got: $ps1" ;;
  esac
  case "$rendered" in
    *$'\033['*) fail "expected no ANSI escapes in rendered zsh prompt for TERM=dumb" ;;
  esac
}

test_bash_color_terminal_sets_green_and_blue_prompt
test_bash_dumb_terminal_sets_uncolored_prompt_even_with_colorterm

if command -v zsh >/dev/null 2>&1; then
  test_zsh_color_terminal_sets_green_and_blue_prompt
  test_zsh_unknown_terminfo_with_colorterm_enables_color_prompt
  test_zsh_dumb_terminal_sets_uncolored_prompt_even_with_colorterm
fi

printf 'PASS: shell prompt color detection and formatting\n'
