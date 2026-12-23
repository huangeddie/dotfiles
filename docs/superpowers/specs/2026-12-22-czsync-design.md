# Apply chezmoi across Rex hosts

Run `czsync` from any directory to push the committed chezmoi source once, then synchronize and apply on the initiating machine and each configured Rex peer. Leave `git sync`, `cza`, `czau`, and the unrelated upstream tool `chezmoi-sync` unchanged.

## Approaches

Use the existing Git sync coordinator and run apply in the same per-host job. A second blind broadcast after `git sync` could apply stale or skipped sources. Use the agreed conflict-safe default instead of always mirroring `cza`: `chezmoi apply --no-tty --error-on-conflict`, with `czsync --force` opting into `--force --keep-going` instead of `--error-on-conflict`.

## Behavior and boundaries

Resolve each machine's own `chezmoi source-path`. Require a clean local Git source before pushing; never commit for the user. No apply if the push fails. Each host must be on the requested branch, clean, and at the pushed SHA before applying, whether just fast-forwarded or already current. Never override these checks with `--force`. No new helper is needed on receivers. Respect machine-specific config, scripts and package policies without requesting upgrades or handling sudo passwords.

Report Git and apply outcomes separately per host. One host's failure must not prevent the others from applying. Return nonzero on incomplete sync, with a clear warning when an operation may still be running. Keep the empty-session cleanup fix.

Use fake commands and disposable checkouts for QA. Do not push real dotfiles or run fleet applies during implementation. Applying dotfiles can install or remove packages; preview pending removals before real deployments.
