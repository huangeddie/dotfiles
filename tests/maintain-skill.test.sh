#!/usr/bin/env bash
# Contract of the maintain skill with the watcher that launches it and parses
# its ledgers. Reads the skill's files; runs nothing. Run with bash or zsh.
set -eu

repo_dir=$(cd "$(dirname "$0")/.." && pwd)
skill="$repo_dir/dot_agents/packages/exact_coding/exact_skills/maintain/SKILL.md"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

[ -f "$skill" ] || fail "missing skill file: $skill"

# The YAML between the first two `---` lines.
frontmatter=$(awk 'NR == 1 && $0 != "---" { exit } NR > 1 && $0 == "---" { exit } NR > 1' "$skill")

# A line containing exactly this text, anywhere in the skill.
has() { grep -qF -- "$1" "$skill"; }
has_line() { grep -qxF -- "$1" "$skill"; }

test_frontmatter_names_the_skill_and_describes_it() {
  printf '%s\n' "$frontmatter" | grep -qx 'name: maintain' ||
    fail 'frontmatter must have "name: maintain"'
  # The description is inline or folded onto the indented lines below its key.
  description=$(printf '%s\n' "$frontmatter" | awk '
    /^description:/ { on = 1; sub(/^description:[ \t]*/, ""); print; next }
    on && /^[ \t]/ { print; next }
    { on = 0 }' | tr -d ' \t\n')
  [ -n "$description" ] || fail 'frontmatter must have a non-empty description'
}

test_skill_stays_visible_to_agents_so_the_watcher_can_invoke_it() {
  if printf '%s\n' "$frontmatter" | grep -q 'disable-model-invocation'; then
    fail 'the skill must not set disable-model-invocation'
  fi
}

test_skill_fits_in_one_read() {
  lines=$(wc -l < "$skill")
  [ "$lines" -le 500 ] || fail "skill is $lines lines; the limit is 500"
}

test_every_ledger_line_kind_is_given_verbatim() {
  for kind in \
    'Directives:' \
    'Example:' \
    'Baseline <iso> <revision>' \
    'Audit <iso> <from>..<to>: started' \
    'Ruling: <ready | your call | held back>' \
    'Audit <iso> [#<n>]: Ruling: skip silences <this finding | the kind> — <how the reason was read> — <cost if wrong>' \
    'Fix:' \
    'Audit <iso>: reported <n> ready, <n> your call, <n> held back — <report path>' \
    'Verdict:' \
    'Audit <iso>: closed'; do
    has "$kind" || fail "missing ledger line kind: $kind"
  done
}

test_fixed_message_is_given_verbatim() {
  for line in \
    '<target>: <n> ready to fix, <n> needs your call' \
    'Report: <url>' \
    'Reply here: do 1, 2 · do 3a · skip 3, <reason> · skip'; do
    has_line "$line" || fail "missing fixed message line: $line"
  done
}

test_hidden_skills_are_named_as_files_to_read() {
  for hidden in asd-ste100 multi-media-report; do
    has "$hidden/SKILL.md" ||
      fail "the skill must name $hidden/SKILL.md as a file to read"
  done
}

test_report_instructions_are_a_file_the_skill_names() {
  has '`resources/report.md`' ||
    fail 'the skill must name resources/report.md as a file to read'
  [ -s "$(dirname "$skill")/resources/report.md" ] ||
    fail 'missing or empty file: resources/report.md'
}

test_frontmatter_names_the_skill_and_describes_it
test_skill_stays_visible_to_agents_so_the_watcher_can_invoke_it
test_skill_fits_in_one_read
test_every_ledger_line_kind_is_given_verbatim
test_fixed_message_is_given_verbatim
test_hidden_skills_are_named_as_files_to_read
test_report_instructions_are_a_file_the_skill_names
printf 'PASS: maintain skill frontmatter, size, ledger lines, message and files\n'
