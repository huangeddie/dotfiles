---
name: dispatch
description:
  Dispatch one interactive coding agent per task from the project's task
  tracker, each in its own terminal session, so the user can scope each task
  with its agent separately.
---

Project task trackers varies across workspaces. Most likely, the project tracker
is documented in the project's AGENTS.md file, otherwise the user should
specify.

Terminal multiplexers also vary across workspaces and the term "terminal
session" also varies, but we primarily use two:

- Rex
  - "terminal session" => `tab`
- Herdr
  - "terminal session" => `space`

**Scope:** This skill reads tasks, creates a workspace per task (when the
project is version-controlled), opens terminal sessions, and marks successfully
dispatched tasks as `in-progress` in the project tracker (when the tracker
supports task status). It does not implement, complete, reschedule, or otherwise
edit tasks. Each dispatched agent owns its own task from there.

## 1. Get the selection from the user

The user MAY say which tasks to work on. Examples:

- A priority threshold: "p3 and higher" means p1, p2 and p3.
- A section: "everything in UI".
- Named tasks, labels, or ID

If the request names no selection, assume all "open" tasks. Do not assume "all
tasks".

Also be mindful of tasks already marked `in-progress` or _existing_ agent
sessions that may already be working on some of these tasks. Proactively suggest
skipping those tasks to dispatch.

## 2. Read the tasks

For each matching task, collect:

- the content and description
- the section and priority
- the ID
- subtasks
- comments, if any

## 3. Create one workspace per task

Because agent sessions are tied to their startup working directory, you MUST
create each task's workspace before launching its terminal session (when the
project is tracked by Git or Jujutsu). Use the `workspace` skill:

- For Git, run `command wt new "<task title>"` so it bypasses the shell wrapper
  (leaving the current shell's directory and tab title untouched) and prints the
  new worktree's absolute path.
- For Jujutsu, create a new `jjd` workspace and capture its path.

If the project is not version-controlled, use the current working directory. If
workspace creation fails for a task, report the failure and skip dispatching
that task.

## 4. Write one brief per task

Write each brief to a fresh temporary directory, for example from `mktemp -d`.
Do not write briefs inside the repository.

Each brief contains:

1. **The protocol.** Use this text as is:

   > You own one task from the project tracker. The user will discuss the
   > details with you in this tab. You are already in your task's workspace; do
   > not create another one. Brief yourself on the project. Then ask the user
   > your clarifying questions, each with a recommended answer. Once your work
   > is done, mark the task as "complete".

2. **The task.** Include its content, description, section, priority, Todoist
   ID, subtasks and comments.
3. **Decisions already made.** If this conversation already settled any details
   of the task with the user, list them as settled. The agent must not ask about
   them again.
4. **Starting pointers.** Name the files, code or docs you already found that
   matter, so the agent doesn't search for them again. Do not add a design of
   your own that the user has not approved.

If a task is vague enough to need design work, such as a new feature with no
clear behavior, tell its agent to brainstorm the design with the user before
writing a spec.

## 5. Open one terminal session per task

Open each task's terminal session rooted in the workspace directory created in
Step 3, named after the task.

For each task, unless the user names a specific CLI, launch the interactive
agent via `a -i "<brief prompt>"` in an interactive login shell. `a` selects an
available harness and model uniformly at random from
`~/.config/agent-launcher/config.toml`, handles each CLI's prompt flag, and
prints `a: <harness> (<model>)` on startup.

When the agent exits, the tab drops into a login shell instead of closing.

## 6. Verify and report

After a few seconds, capture each new terminal session. Confirm that the agent
started and is working on its brief, noting the `a: <harness> (<model>)` startup
line when launched via `a`. If an agent failed to start, report it. Do not
reopen it without telling the user.

Mark every task whose agent started successfully as `in-progress` in the project
tracker (for example, `status: in-progress` in Obsidian task frontmatter), if
the tracker supports it. Leave any task whose agent failed to start unchanged.

Report the result as a table of tab names, tasks, workspaces, and CLIs/models.
Note any agent whose brief contains settled decisions, and any agent told to
start with a design session. Give the path of the brief directory.
