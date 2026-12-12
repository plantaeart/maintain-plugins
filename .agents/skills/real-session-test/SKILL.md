---
name: real-session-test
description: Use when a change touches a dialog, picker, slash command, banner or anything drawn by ctx.ui (for example the /maint-update-all checklist) - drives a real omp TUI in tmux against the working-tree extension inside a sandbox HOME, because the rpc e2e tests cannot draw ctx.ui.custom. real-session.sh runs scripted scenarios; manual-session.sh opens a sandboxed omp for trying it by hand. Run it before declaring such a feature done.
---

# real-session-test

Unit tests prove logic and the rpc e2e tests prove the flow, but rpc mode has a `ui.custom` that returns `undefined`: the checklist never draws there. This proves the extension works inside the real TUI.

Reuses `.agents/skills/screenshots/scripts/common.sh` for the sandbox (2 stale plugins + 1 current, pinned one release behind npm, plus a saved session so `Restart now?` appears). So it needs what that needs: network, `tmux`, `omp`, `jq`, `npm`, python3 Pillow. No model or login.

## Run

```bash
bash .agents/skills/real-session-test/scripts/real-session.sh --list        # scenario names
bash .agents/skills/real-session-test/scripts/real-session.sh               # all
bash .agents/skills/real-session-test/scripts/real-session.sh untick_one    # one
```

Exits non-zero and dumps the last screen lines on failure. Sandbox is `/tmp/mp-shots` (`MP_SANDBOX`, must be under `/tmp`: it runs `rm -rf` on it) and is deleted at the end.

Scenarios: `all_ticked`, `untick_one` (only the ticked plugin gets installed; the unticked one is still reported stale), `none_ticked` (`a` then Enter installs nothing), `toggle_all`, `esc_cancels`, `kitty_keys` (Esc/Space/Enter as `CSI u`, which omp enables).

Assertions match plugin names and `->`, never version numbers, because the pins move with npm.

## Try it by hand

```bash
bash .agents/skills/real-session-test/scripts/manual-session.sh
```

Opens omp in a `/tmp/mp-manual.*` sandbox. When omp exits: `[Enter]` relaunch with `--continue`, `[r]` reseed the stale plugins (an update leaves them current), `[q]` quit and delete the sandbox. A `kill -9` cannot clean up: remove `/tmp/mp-manual.*` yourself.

## Writing a scenario

Add `s_<name>` to `real-session.sh` (found by `--list` automatically). Helpers: `fresh`, `launch <cwd>`, `slash "<cmd>"`, `key <tmux keys>`, `await <regex> [half-seconds]` (from common.sh); `check <desc> present|absent <regex>`, `count_is <desc> <n> <regex>`, `open_picker`, `untick_second`, `go_and_decline`, `installed <pkg>`, `pinned <pkg>`, `manifest_hash`.

## Rules

- Prove a scenario can fail: break the feature once (e.g. pass `checked` instead of `selected` to `applyUpdates`), see `untick_one` go red, restore.
- Debug with `tmux capture-pane -t mp-shots -p`. Never add or delete anything in the real `~/.omp`.
- For the pi host, or a manifest-safe manual run without tmux, use `sandbox-test`.
