# Agent Harness Config

There're many terminal agent harnesses e.g. Claude Code, Pi, Antigravity. _We
aim to decouple as much of our agent configuration from specific harness
implementations as much as possible_.

As such, we make it an effort to put most of our agent configs including skills,
prompts, and context files under @dot_agents/.

Directory structure:

```text
dot_agents/
├── AGENTS.md                    # Shared agent instructions; applies to ~/.agents/AGENTS.md.
├── dot_claude-plugin/           # Claude Code marketplace; applies to ~/.agents/.claude-plugin/.
│   └── marketplace.json
└── packages/                    # Shared package registry; applies to ~/.agents/packages/.
    └── exact_<package>/         # Non-exact parent lets other chezmoi layers add packages.
        ├── exact_skills/        # Shared skills; applies to skills/.
        ├── dot_claude-plugin/   # Claude Code manifest; applies to .claude-plugin/.
        ├── gemini-extension.json
        ├── plugin.json
        └── package.json         # Pi package manifest.
```

Agent harnesses with configs that don't quite align with our configuration can
refer to those configs by either pointing to the resulting target path
(~/.agents/) or by symlink.

Codex reads the shared instructions through `~/.codex/AGENTS.md`. Each link in
`~/.codex/skills/` points to a package's `skills/` directory, so adding a skill
within `coding`, `devops`, or `superpowers` needs no separate Codex setup.
Run `codex debug prompt-input` to check which instructions and skills it sees.

Note that we have agent-provider specific manifests like `dot_claude-plugin`
within our config. This is ok because it doesn't compromise the content of our
agnostic configs.
