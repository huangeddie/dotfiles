# Agent sync

`agent-sync` checks deployed Superpowers skills against their upstream Git
branch and compares chezmoi's rendered state with deployed `.agents/` files.
Snapshots include contents, executable bits, and symlink targets. It uses the
configured chezmoi source and destination.

```sh
agent-sync --check        # 0 current, 1 stale, 2 error
agent-sync                # Apply and verify managed agent files
```

Both modes require network access: the Superpowers check shallow-clones the
configured upstream branch into a temporary directory, removed afterward.
`--check` does not apply files. The upstream URL is read from the Superpowers
skills section of `.chezmoiexternal.toml`, including nested work-repository
sources, excluding `.git`. `CHEZMOI_SOURCE_DIR` can override source discovery.
The configured chezmoi destination determines target paths. The supported URL
format is `https://github.com/OWNER/REPO/archive/refs/heads/BRANCH.tar.gz`.

Only Superpowers currently has a live upstream freshness check. Other managed
files are checked against chezmoi's cached state. Generic imported-repository
updates are not implemented yet.

## Layered sources

A consuming repository (e.g. the internal work repository, which nests this
repository as `_personal/`) declares extra chezmoi sources applied before its
own in its chezmoi data:

```yaml
chezmoiLayers:
  - source: _personal                       # relative to the configured source
    persistentState: personal-state.boltdb  # relative to the chezmoi config dir
```

Without `chezmoiLayers`, only the configured source is used. Each source checks
and applies only the targets it manages (`chezmoi source-path`), layers first in
declared order, then the configured source; later sources override earlier ones
when both manage the same target path.

Each layer is an upstream dependency: `git fetch` compares it with its tracking
branch. Behind is stale; unpublished commits and missing upstreams are
informational. Sync aborts before any change if a layer has uncommitted tracked
changes or has diverged, otherwise fast-forwards it (`git merge --ff-only`)
before applying. Sync does not commit the parent repository's new submodule
pointer or apply the layer's non-agent dotfiles; it prints a reminder to commit
the pointer and run `chezmoi apply`.

Sync force-applies only `.agents/`, excluding scripts, and refreshes its
external sources. **Local edits under `.agents/` are overwritten and extra
files in exact directories can be removed.** It does not apply unrelated
dotfiles.

Disk and live upstream checks must pass during verification; if upstream
changes during sync, verification can fail and the command must be rerun.

This command replaces `chezmoi-sync`, `sync-upstream`, `sync-codex`,
`check-superpowers-freshness`, and `refresh-codex`; chezmoi removes the old
executables on apply. `--refresh` remains an alias for `--sync`.

Requires Python 3, Git, and chezmoi.

## Verification

Deterministic unit tests use fake command runners and in-memory filesystem data:

```sh
python3 tests/agent-sync.test.py
```

Manual QA exercises real filesystem and chezmoi effects in temporary fixtures:

```sh
python3 docs/qa/agent-sync.py
agent-sync --check  # Live network checks
```

Keep QA out of hooks and CI.
