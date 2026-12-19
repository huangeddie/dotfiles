-- Rex config migrated from Herdr, Ghostty, kitty, Alacritty and iTerm2.

-- Herdr (~/.config/herdr/config.toml), prefix ctrl+space
rex.bind("ctrl+space>j", "pane.focus", { direction = "down" })
rex.bind("ctrl+space>h", "pane.focus", { direction = "left" })
rex.bind("ctrl+space>l", "pane.focus", { direction = "right" })
rex.bind("ctrl+space>k", "pane.focus", { direction = "up" })
rex.bind("ctrl+space>c", "client.tab.new")
rex.bind("ctrl+alt+n", "client.tab.new")
rex.bind("ctrl+alt+shift+n", "session.new")
rex.bind("ctrl+space>n", "client.tab.next")
rex.bind("ctrl+alt+l", "client.tab.next")
rex.bind("ctrl+alt+j", "session.next")
rex.bind("ctrl+space>p", "client.tab.previous")
rex.bind("ctrl+alt+h", "client.tab.previous")
rex.bind("ctrl+alt+k", "session.previous")
rex.bind("ctrl+space>-", "pane.split", { direction = "down" })
rex.bind("ctrl+space>v", "pane.split", { direction = "right" })
rex.bind("ctrl+alt+a", "client.sidebar.toggle")
rex.bind("ctrl+space>z", "pane.zoom")
-- Programs that use the prefix key themselves still receive it.
rex.bind("ctrl+space>ctrl+space", "pane.send_key", { key = "ctrl+space" })

-- Ghostty (~/.config/ghostty/config)
rex.bind("shift+insert", "pane.paste")
rex.bind("alt+cmd+h", "pane.focus", { direction = "left" })
rex.bind("alt+cmd+j", "pane.focus", { direction = "down" })
rex.bind("alt+cmd+k", "pane.focus", { direction = "up" })
rex.bind("alt+cmd+l", "pane.focus", { direction = "right" })

-- iTerm2 (Default profile Keyboard Map)
rex.bind("delete", "pane.send_key", { key = "ctrl+d" })

-- Fork the focused pane's agent into a split (docs/agent-fork.md).
local function agent_fork(direction)
  return function(ctx)
    local block = {
      flavor = "com.superlogical.terminal.shell",
      options = {
        command = { "agent-fork", "--from", "rex:" .. ctx.block_id },
        interactive = true,
      },
    }
    -- Ask for the fork's name, so that it can be told from its source. An
    -- empty or cancelled answer leaves the new pane unnamed.
    local answered, name = pcall(rex.ui.input, { title = "Name the fork" })
    if answered and type(name) == "string" and name ~= "" then
      block.label = name
    end
    return rex.call("session.new_split", {
      session_id = ctx.session_id,
      anchor_id = ctx.block_id,
      direction = direction,
      side = "after",
      focus = true,
      layout = rex.layout.block(block),
    })
  end
end
rex.action({ name = "agent_fork_right", title = "Fork Agent Right", run = agent_fork("horizontal") })
rex.action({ name = "agent_fork_down", title = "Fork Agent Down", run = agent_fork("vertical") })
rex.bind("ctrl+alt+f", "agent_fork_right")
rex.bind("ctrl+alt+shift+f", "agent_fork_down")
rex.bind("ctrl+space>f", "agent_fork_right")
rex.bind("ctrl+space>shift+f", "agent_fork_down")

-- Remote hosts
rex.host({
  label = "minipc.taild2f9b4.ts.net",
  endpoint = "https://minipc.taild2f9b4.ts.net",
})
