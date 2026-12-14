-- Keymaps are automatically loaded on the VeryLazy event
-- Default keymaps that are always set: https://github.com/LazyVim/LazyVim/blob/main/lua/lazyvim/config/keymaps.lua
-- Add any additional keymaps here

local path_util = require("util.path")

-- Path copying keymaps (<leader>y...)
vim.keymap.set({ "n", "x" }, "<leader>yp", function()
  path_util.copy_path()
end, { desc = "Copy relative path" })

vim.keymap.set({ "n", "x" }, "<leader>yP", function()
  path_util.copy_path({ absolute = true })
end, { desc = "Copy absolute path" })

vim.keymap.set({ "n", "x" }, "<leader>ya", function()
  path_util.copy_path({ annotated = true })
end, { desc = "Copy annotated path (@)" })

vim.keymap.set("n", "<leader>yd", function()
  path_util.copy_path({ dir_only = true })
end, { desc = "Copy directory path" })

vim.keymap.set("n", "<leader>yD", function()
  path_util.copy_path({ dir_only = true, annotated = true })
end, { desc = "Copy annotated directory path (@)" })

vim.keymap.set("n", "<leader>yA", function()
  path_util.copy_path({ all_buffers = true, annotated = true })
end, { desc = "Copy all open buffer paths (@)" })

-- LazyVim overrides Neovim 0.13's built-in <C-l> (which clears multicursors)
-- with right-window navigation. Clear active multicursors first when present.
local mc_ns = vim.api.nvim_create_namespace("nvim.multicursor")
vim.keymap.set("n", "<C-l>", function()
  if #vim.api.nvim_buf_get_extmarks(0, mc_ns, 0, -1, { limit = 1 }) > 0 then
    vim.api.nvim_buf_clear_namespace(0, mc_ns, 0, -1)
    return
  end
  vim.cmd.wincmd("l")
end, { desc = "Clear multicursors or go to right window" })
