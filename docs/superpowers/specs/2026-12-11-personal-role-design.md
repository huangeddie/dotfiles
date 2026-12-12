# Personal package role

Keep personal tools off work machines without publishing employer policy or maintaining a second package list.

## Approaches

A public `work` exclusion list would require an exception for every personal tool. We chose an additive `personal` role instead: classify each package once and let the existing role selector decide where it belongs. Packages assigned to `base` still reach work machines unless denied.

## Scope

- `base` MUST remain required. `personal` MAY be selected independently on macOS and Linux. `gaming` stays Linux-only.
- Only CodexBar moves to `personal`. Its cask and tap MUST be absent from a base-only plan. Deny policy MUST still take precedence when `personal` is selected.
- Fresh direct `chezmoi init` runs SHOULD ask about personal packages. Explicit role selections MUST be preserved without prompting. No work detection, private repository changes, or blocklist migration.

## Migration and verification

Existing configurations keep their roles. On this personal Mac, select `["base", "personal"]` before the next apply; base-only Homebrew cleanup would remove CodexBar. Preview changes without running unrelated cleanup. Document the opt-in and test role validation, initialization, package selection, and denial with rendered plans rather than live installations.
