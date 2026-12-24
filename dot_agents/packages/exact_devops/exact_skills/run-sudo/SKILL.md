---
name: run-sudo
description:
  Use when a command requires sudo or fails with a permission error that needs
  elevated privileges.
---

When running in Rex (`REX_BLOCK` is set), do not just tell the user to run a
`sudo` command—open a named, non-focused Rex tab running it, then wait for it to
finish so you can continue automatically:

```sh
rex window new 'sudo: <short task>' --focus=false --keep-open \
  -c "$PWD" --json -- \
  sh -c 'printf "sudo %s\n\n" "$*"; exec sudo "$@"' _ <command> [args...]
```

1. **Wait for completion:** Using `.block_ids[0]` from the JSON output, run
   `rex wait <block_id>` (as a background task when your runtime notifies on
   completion, so you can tell the user the tab title and exact command queued;
   otherwise wait directly). `rex wait` returns the command's exit status
   immediately after it finishes, even with `--keep-open`.
2. **Inspect and continue:** Capture output with
   `rex capture -b <block_id> --trim`, close the tab on success
   (`rex block close <block_id>`), and continue your work. Leave the tab open
   if it failed.
3. **Fallback & safety:** For compound commands (`&&`, pipes, redirects), pass
   `sh -c '...'` as `<command>`. If `REX_BLOCK` is unset or `rex` is
   unavailable, give the user the command in chat. Never ask for a sudo password
   in chat or pass credentials via stdin or `--env`.
