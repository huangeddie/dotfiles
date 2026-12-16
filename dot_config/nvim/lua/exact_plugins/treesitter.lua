return {
	{
		"nvim-treesitter/nvim-treesitter",
		opts = function(_, opts)
			vim.list_extend(opts.ensure_installed, {
				"swift",
			})
		end,
	},
	{
		"nvim-treesitter/nvim-treesitter-textobjects",
		opts = function(_, opts)
			-- Preserve Neovim 0.13's built-in ]C / [C multicursor navigation
			-- (LazyVim maps them buffer-locally to next/prev class end).
			local keys = vim.tbl_get(opts, "move", "keys")
			if keys then
				if keys.goto_next_end then
					keys.goto_next_end["]C"] = nil
				end
				if keys.goto_previous_end then
					keys.goto_previous_end["[C"] = nil
				end
			end
		end,
	},
}
