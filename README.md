# dotfiles

Personal dotfiles managed with [chezmoi](https://www.chezmoi.io/). Reference the
chezmoi skill for more info.

## Tautological tests

Avoid and proactively delete tests that only repeat what a source file says.
Ask **what bug would this test catch?**

[Commit `09d3da2`](https://github.com/huangeddie/dotfiles/commit/09d3da2f329895ef8fd0abededc5047cc25a0d61)
removed a test that searched the `maintain` skill’s Markdown for exact ledger
labels and reply instructions. It failed when the old format was retired and
could pass even if the skill never produced a usable audit.

The same commit removed `expect(DEFAULT_INTERVAL_SECONDS).toBe(60)` and kept
the check that `parseArgs([])` returns a 60-second interval. That check catches
a parser that ignores the default, even when the constant is correct.

## Machine roles

Every machine MUST select `base`. Both macOS and Linux MAY opt into
`personal`. Linux machines MAY independently select `gaming` for Steam.

| Machine                       | `machineRoles`                    |
| ----------------------------- | --------------------------------- |
| Work Mac or Ubuntu web host   | `["base"]`                        |
| Personal Mac or Linux desktop | `["base", "personal"]`            |
| Personal Linux gaming desktop | `["base", "personal", "gaming"]`  |

Fresh direct installations ask about personal packages during `chezmoi init`
and gaming on Linux. Explicit role selections are preserved without prompting.

**Existing personal machines:** before the next apply, run `chezmoi edit-config`
and add `"personal"` to `[data].machineRoles` to keep the previous package set.
Inspect `chezmoi diff` before running `chezmoi apply`. Without `personal`:

- Homebrew cleanup removes Cloudflared, CodexBar, gcloud CLI, Hex, mise,
  sccache, vips, XcodeGen and Zig on macOS, unless retained as dependencies.
- Bun global cleanup removes Pi and Todoist CLI on both platforms.
- Custom installers skip Claude Code and Codex on macOS and Codex, Hex, and
  Tailscale on Linux without uninstalling existing copies.

Removing `gaming` purges the managed Steam packages. Package denials still
apply to every selected role.

## Package policy

A repository that composes this one can deny package-name prefixes:

```toml
[data]
machineRoles = ["base"]

[data.packagePolicy]
deniedPrefixes = ["unauthorized-prefix"]
```

Prefixes match actual installation names (for example `fd-find`, not the logical
ID `fd`), not catalog keys. Custom recipes use their logical ID as the policy
name. Packages whose names start with a denied prefix are never installed.
Managed Homebrew and Bun packages that later become denied are removed by their
authoritative bundle/global cleanup. Managed apt packages matching a denied
prefix are excluded from installation and left untouched on the host rather than
purged. Custom script installers are skipped, but their existing installations
cannot be automatically removed because they have no uninstall instruction.

A composing repository that owns its own chezmoi config should also set the
top-level `umask = 0o022`, as `.chezmoi.toml.tmpl` does. Otherwise chezmoi
resets managed directories such as `~/.local/bin` to group-writable under
Ubuntu's default umask (0002), which installers like Hex refuse.

`blocked_prefixes` remains accepted for older configuration during migration.
Its entries are combined with `packagePolicy.deniedPrefixes`, so either field
can deny a package. New configuration must use `packagePolicy.deniedPrefixes`.

## Retired apt packages

When a Linux apt package is retired from this repository, move it to the durable
tombstone list, `packageRemovals.linux.apt`, rather than simply deleting it from
the package list. Tombstones tell the next apply to mark installed retired
packages automatic so `apt-get autoremove --purge` removes them when nothing
else depends on them, and to purge residual `config-files` entries.
Disabling a role is different: it removes only the packages managed exclusively
by that inactive role and does not create a tombstone.

## Authoring the package catalog

`.chezmoidata/packages.yaml` groups installation recipes by logical package ID.
For example, `fd` maps to different native names, while `steam` owns two apt
names. A missing OS recipe installs nothing on that OS:

```yaml
packages:
  fd:
    role: base
    install:
      darwin: { brew: fd }
      linux: { apt: [fd-find] }
  steam:
    role: gaming
    install:
      linux: { apt: [steam-installer, steam-devices] }
  claude-code:
    role: personal
    install:
      darwin:
        order: 20
        custom:
          executable: claude
          install: |-
            curl -fsSL https://claude.ai/install.sh | bash
```

Declare each Bun global explicitly on both OSes when needed (`bun: prettier`);
there is no platform inheritance. Custom `order` controls installer sequence on
each OS. Third-party Homebrew formulae and casks requiring trust use
`trusted: true` on their `brew` or `cask` recipe; this does not trust a whole
tap. Cask trust names are qualified with `tap` when the cask name is
unqualified. Apt retirement tombstones belong under `packageRemovals.linux.apt`,
not under a package entry.

Consumers overriding old OS-first paths such as `packages.linux.apt.roles` or
`packages.bun.global.roles` must migrate to logical entries in `packages` and
`packageRemovals`; consumers specifying only machine roles and deny policy need
no change. Preview all removals with `chezmoi diff` before manually applying.

## Verify and apply

Run the tests and inspect the selected package data and pending changes:

```bash
# One-time deterministic TypeScript test dependency installation.
bun install --cwd tests --frozen-lockfile
for test_file in tests/*.test.sh; do bash "$test_file"; done
bun test tests/*.test.ts
chezmoi data | jq '{machineRoles, packagePolicy}'
chezmoi diff
```

Inspect all removals in `chezmoi diff` before `chezmoi apply`. Default
`chezmoi apply` (`cza`) installs missing declared packages and removes
retired/undesired ones without upgrading already-installed packages. To
explicitly upgrade installed Homebrew, Bun global, and declared Linux `apt`
packages, pass `--override-data '{"upgradePackages":true}'` (or use the `czau`
alias):

```bash
chezmoi apply --override-data '{"upgradePackages":true}'
```

Do not add network or production-package QA to automated CI; run any real
package changes manually on the intended machine.

## Agent sync

Use `agent-sync`, [source](dot_local/bin/executable_agent-sync), to check and
sync upstream agent skills and layered `.agents/` inputs locally (distinct from
`czsync`, which pushes and applies dotfiles across Rex hosts).
