#!/usr/bin/env bash
# Opens a REAL omp against the working-tree extension in a throwaway HOME seeded with stale plugins.
# Lives in a mktemp dir under /tmp, kept across omp restarts and deleted on quit (any way out).
# Never touches ~/.omp. Needs network (pins come from npm). Usage: manual-session.sh
MP_SANDBOX="$(mktemp -d /tmp/mp-manual.XXXXXX)"
export MP_SANDBOX
. "$(dirname "${BASH_SOURCE[0]}")/../../screenshots/scripts/common.sh"
trap 'tmux kill-session -t $T 2>/dev/null; rm -rf "$S" "$PINS"; echo "sandbox removed: $S"' EXIT
trap exit HUP TERM # closing the terminal still runs the EXIT cleanup

reset_sandbox
echo "sandbox: $S (deleted when you quit)"
echo "stale: ${STALE_PKGS[*]}   current: ${CURRENT_PKGS[*]}"
echo "try /maint-update-all: untick with Space, a = all/none, Enter = update, Esc = cancel"
cd "$S/proj" || exit 1

while true; do
	env HOME="$S/home" omp --continue -e "$REPO/$ENTRY"
	read -r -n1 -p $'\nomp exited. [Enter] omp --continue  [r] reseed the stale plugins  [q] quit and delete sandbox: ' key || break
	echo
	case "$key" in r | R) reset_sandbox ;; q | Q) break ;; esac
done
