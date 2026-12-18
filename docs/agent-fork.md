# agent-fork

Fork the agent in the focused pane into a split pane. Installed by chezmoi as
`~/.local/bin/agent-fork`. Needs Python 3.11+ (`tomllib`); no third-party
dependencies.

| Action            | Herdr App          | Rex                                       |
| ----------------- | ------------------ | ----------------------------------------- |
| Fork to the right | `ctrl-alt-f`       | `ctrl+alt+f`, `ctrl+space>f`              |
| Fork below        | `ctrl-alt-shift-f` | `ctrl+alt+shift+f`, `ctrl+space>shift+f`  |

## How it works

The key splits the focused pane and runs `agent-fork --from <source>` in the new
pane, where `<source>` is `herdr:<terminal>` or `rex:<block>`:

- Herdr App: the `agent-fork-right` and `agent-fork-down` mods
  (`.chezmoitemplates/herdr-app-fork.js.tmpl`).
- Rex: the `agent_fork_right` and `agent_fork_down` actions in
  `dot_config/rex/init.lua`.

`agent-fork` asks the multiplexer which program runs in the source pane, finds
the harness with that command in `~/.config/agent-launcher/config.toml`, changes
to the source program's folder, and replaces itself with the fork. The source
pane is not touched. When the pane cannot fork, it prints the reason and waits
for Enter.

The key also asks for a name for the new pane, because an unnamed fork and its
source look the same in the agent list. Herdr App shows its own rename prompt
on the new pane (`pane.rename`); Rex asks before it splits and sets the answer
as the block's label. An empty or cancelled answer leaves the pane unnamed. The
source pane keeps its name.

## Harness settings

All optional, in the harness's table of the agent-launcher config:

| Key              | Meaning                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------- |
| `fork_args`      | Arguments that start the fork. `{id}` is the source session. Without it, no fork.         |
| `fork_input`     | Text typed into the new pane once its program reports `idle` or `done`.                   |
| `session_record` | JSON file with a `conversation` key; `{pane}` is the source pane. REQUIRED with `{id}`.   |

A harness that forks with a flag needs only `fork_args`. A harness that forks
with a command inside its session resumes the source session with `fork_args`
and gives the command as `fork_input`.

## Limits

- Claude uses `--continue --fork-session`, which forks the latest session of
  the folder. With two Claude sessions in one folder it can fork the other one.
- A harness with `{id}` can fork only after something wrote its session record.
- Pi is not set up: `pi --fork` needs a session ID that nothing records yet.

## Tests

```sh
python3 tests/agent-fork.test.py   # fake-backed unit tests
```

QA by hand: press the keys on a pane that runs an agent, on a plain shell (it
MUST explain and wait), and on a harness without `fork_args`.
