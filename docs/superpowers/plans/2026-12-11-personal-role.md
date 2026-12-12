# Personal package role implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make ten tools opt-in without changing the private work repository.

**Architecture:** Extend the existing role policy, not the resolver. Each logical package keeps its recipes and gains one new role assignment.

**Tech Stack:** chezmoi Go templates, YAML, TOML, Bash and Python fixtures.

**Spec:** [Personal role](../specs/2026-12-11-personal-role-design.md)

## Global Constraints

Require `base`; allow `personal` on both systems and `gaming` only on Linux. Preserve explicit roles, denial rules and non-package dotfiles. No full apply or cleanup.

## Review Focus

- Existing `base` must not prompt or opt in.
- Linux gaming and personal selections must be independent.
- Inactive casks must not add taps or trust.
- Denials still match scoped Bun installation names.
- This Mac must retain its existing resolved package set, including Pi.

---

### Task 1: Add the role and migrate the selected packages together

**Files:** `.chezmoidata/packages.yaml`, `.chezmoi.toml.tmpl`, `.chezmoitemplates/validate-machine-package-data.tmpl`, `.chezmoitemplates/validate-package-catalog.tmpl`, `README.md`, `docs/qa/todoist-create.sh`, `tests/{machine-package-roles,package-catalog,bun-package-management,darwin-install-packages-template,linux-install-packages-template,upgrade-packages}.test.sh`.

**Interfaces:** `machineRoles: string[]` and `machineRolePolicy.platforms` feed the existing `resolve-packages.tmpl` JSON plan. No new config keys.

- [ ] Before changes save this Mac’s resolved plan to a temporary file: `chezmoi execute-template '{{ includeTemplate "resolve-packages.tmpl" . }}' | jq -S .`. Save an equivalent Linux base plan with the OS override.
- [ ] RED: In `machine-package-roles.test.sh` exercise the fresh `Install personal packages` prompt and explicit roles. Assert `existing == ['base']`, `darwin_yes == ['base', 'personal']`, and all four Linux combinations; retain missing-base and Darwin gaming rejection cases.
- [ ] RED: In `package-catalog.test.sh` render synthetic personal packages and assert `inactive == empty`, `active['homebrew']['trustedCasks'] == ['example/tap/tool']`, and `denied['bun'] == []` for a scoped prefix. Run `bash tests/machine-package-roles.test.sh` and `bash tests/package-catalog.test.sh`; confirm failures for missing personal support.
- [ ] GREEN: Set canonical platform lists to `[base, personal]` and `[base, personal, gaming]` respectively, update both validators, prompt only when roles are absent, and move the ten IDs from the spec. Update embedded policy fixtures and QA, not the selected roles of unrelated cases.
- [ ] Verify the six named suites. Distinguish known Linux upgrade fixture failures on macOS `/bin/bash` 3.2 from regressions. Compare rendered plans: personal must reproduce each saved base plan; base alone must omit exactly the ten macOS recipes and their unneeded taps/trust, and only Hex, Pi and Todoist CLI on Linux. Verify explicit denial still wins.
- [ ] Document migration and cleanup in `README.md`. Use `chezmoi edit-config` to select `["base", "personal"]` on this Mac, preserving unrelated settings. Check `chezmoi data`, compare the live plan with the saved baseline, and inspect `chezmoi diff` without applying.
- [ ] Run `git diff --check` and commit the scoped files together as `feat(packages): make personal tools opt-in across macOS and Linux`.
