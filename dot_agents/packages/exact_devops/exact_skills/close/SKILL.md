---
name: close
description:
  Use when asked to close the agent's pane, tab, terminal, or multiplexer session.
---

Close your own Rex pane using the `close` helper, which resolves your inherited
`REX_BLOCK` (and optional `REX_SESSION`)—never UI focus. It never closes sibling
panes, tabs, or the whole session; your tab closes when that was its last pane.

Finish any reporting first, then run `close` as your final tool call:

```sh
close
```

If `close` exits nonzero (missing context or a failed command), report its error
instead of choosing another target or running UI focus commands.

To close after removing your worktree, chain `close` after successful removal in
the same final Bash call (`... && close`); see the `clean-merge` skill.
