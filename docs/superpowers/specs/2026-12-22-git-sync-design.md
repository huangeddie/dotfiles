# Git sync over Rex

Run `git sync` (or `gus`) in a checkout to push the current branch once and bring the other machines up to date without visiting each terminal. Preserve the checkout's home-relative path, including `~/GitHub/...` and chezmoi's own source directory. Install through chezmoi; leave normal Git commands alone.

## Approaches

Use the selected explicit Rex fan-out: immediate results without another service, at the cost of retrying offline machines. Scheduled or on-entry pulls would change a checkout unexpectedly. Webhooks need additional infrastructure.

## Behavior

After a successful push, discover Rex peers, run the updates concurrently without taking focus, and report each result. Only fast-forward clean, matching checkouts on the same branch to the pushed commit. Skip missing, dirty, wrong-branch, ahead or diverged checkouts. Never clone, stash, reset, force, or apply dotfiles. Report unreachable machines and failures; rerunning is safe. The implementation chooses the command transport and status format. Verify with fakes and disposable repositories, not a real fleet push.
