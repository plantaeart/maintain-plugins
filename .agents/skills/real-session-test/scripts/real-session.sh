#!/usr/bin/env bash
# Drives a REAL omp TUI (tmux) against the working-tree extension, in a sandbox HOME. Never touches ~/.omp.
# Usage: real-session.sh [--list] [scenario-name...]   (default: all scenarios)
# Needs network (the sandbox pins plugins one release behind npm) and the tools common.sh checks for.
MP_COLS=110 MP_ROWS=40
. "$(dirname "${BASH_SOURCE[0]}")/../../screenshots/scripts/common.sh"

PLUGINS="$S/home/.omp/plugins"
PICKER="Update which plugins\?"
ESC_KITTY=(-H 1b 5b 32 37 75)   # CSI 27 u: Esc as the Kitty keyboard protocol sends it (omp turns it on)
SPACE_KITTY=(-H 1b 5b 33 32 75) # CSI 32 u
ENTER_KITTY=(-H 1b 5b 31 33 75) # CSI 13 u

check() { # check <desc> <present|absent> <regex>; retries up to 5s so a slow redraw is not a false failure
	local got
	for _ in $(seq 10); do
		if screen | grep -qE "$3"; then got=present; else got=absent; fi
		[ "$got" = "$2" ] && break
		sleep 0.5
	done
	if [ "$got" = "$2" ]; then echo "  ok   $1"; else echo "  FAIL $1 (expected $2: $3)"; FAILS=$((FAILS+1)); screen | grep -v '^\s*$' | tail -12; fi
}
count_is() { # count_is <desc> <n> <regex>: number of screen lines matching
	local n
	for _ in $(seq 10); do n=$(screen | grep -cE "$3"); [ "$n" = "$2" ] && break; sleep 0.5; done
	if [ "$n" = "$2" ]; then echo "  ok   $1"; else echo "  FAIL $1 (expected $2 lines of $3, got $n)"; FAILS=$((FAILS+1)); screen | grep -v '^\s*$' | tail -12; fi
}
manifest_hash() { cat "$PLUGINS/package.json" "$PLUGINS/omp-plugins.lock.json" | md5sum; }
installed() { jq -r .version "$PLUGINS/node_modules/$1/package.json"; }
pinned() { awk -v n="$1" '$1 == n { print $2 }' "$PINS"; }
cursor_plugin() { screen | grep -E '^> \[.\]' | sed -E 's/.*⬆️ ([^:]+):.*/\1/'; } # plugin name under the picker cursor
open_picker() { slash "/maint-update-all"; await "$PICKER"; }
# Moves to the second row and unticks it, returns its name in $UNTICKED. $1 = "kitty" sends Space as CSI u.
untick_second() {
	key Down
	if [ "${1:-}" = kitty ]; then tmux send-keys -t $T "${SPACE_KITTY[@]}"; sleep 0.4; else key Space; fi
	UNTICKED="$(cursor_plugin)"
}
# Presses Enter ($1 = kitty for CSI u), waits for the install to finish, declines the restart offer.
go_and_decline() {
	if [ "${1:-}" = kitty ]; then tmux send-keys -t $T "${ENTER_KITTY[@]}"; else key Enter; fi
	await "Restart now\?" 160 && key Escape
}

s_all_ticked() {
	echo "[picker opens with every stale plugin ticked, current ones left out]"
	fresh; launch "$S/proj"; open_picker
	count_is "two stale rows, both ticked" 2 '\[✓\] ⬆️'
	count_is "no unticked row" 0 '\[ \] ⬆️'
	check "current plugin not offered" absent "${CURRENT_PKGS[0]}: "
}
s_untick_one() {
	echo "[unticking a row updates only the others]"
	fresh; launch "$S/proj"; open_picker
	untick_second
	count_is "one row unticked" 1 '\[ \] ⬆️'
	go_and_decline
	local other; other=$(for p in "${STALE_PKGS[@]}"; do [ "$p" != "$UNTICKED" ] && echo "$p"; done)
	[ "$(installed "$other")" != "$(pinned "$other")" ] && echo "  ok   $other was updated" || { echo "  FAIL $other still at its old version"; FAILS=$((FAILS+1)); }
	[ "$(installed "$UNTICKED")" = "$(pinned "$UNTICKED")" ] && echo "  ok   $UNTICKED left alone" || { echo "  FAIL $UNTICKED was updated"; FAILS=$((FAILS+1)); }
	slash "/maint-updates-check"
	check "unticked plugin is still reported stale" present "⬆️ $UNTICKED: "
}
s_none_ticked() {
	echo "[ticking nothing installs nothing]"
	fresh; launch "$S/proj"; open_picker
	local before; before=$(manifest_hash)
	key a
	count_is "a unticks everything" 2 '\[ \] ⬆️'
	key Enter
	check "says so" present "Nothing selected"
	[ "$(manifest_hash)" = "$before" ] && echo "  ok   manifest untouched" || { echo "  FAIL manifest changed"; FAILS=$((FAILS+1)); }
}
s_toggle_all() {
	echo "[a toggles all off then back on]"
	fresh; launch "$S/proj"; open_picker
	key a; key a
	count_is "all ticked again" 2 '\[✓\] ⬆️'
}
s_esc_cancels() {
	echo "[Esc cancels, nothing written]"
	fresh; launch "$S/proj"; open_picker
	local before; before=$(manifest_hash)
	key Escape
	check "says so" present "Update cancelled"
	[ "$(manifest_hash)" = "$before" ] && echo "  ok   manifest untouched" || { echo "  FAIL manifest changed"; FAILS=$((FAILS+1)); }
}
s_kitty_keys() {
	echo "[Esc, Space and Enter as the Kitty keyboard protocol sends them]"
	fresh; launch "$S/proj"; open_picker
	tmux send-keys -t $T "${ESC_KITTY[@]}"
	check "Kitty Esc cancels" present "Update cancelled"
	open_picker
	untick_second kitty
	count_is "Kitty Space unticks one row" 1 '\[ \] ⬆️'
	go_and_decline kitty
	[ "$(installed "$UNTICKED")" = "$(pinned "$UNTICKED")" ] && echo "  ok   $UNTICKED left alone" || { echo "  FAIL $UNTICKED was updated"; FAILS=$((FAILS+1)); }
}

ALL=$(declare -F | sed -n 's/^declare -f s_//p')
if [ "${1:-}" = "--list" ]; then echo "$ALL"; exit 0; fi
SCENARIOS=("$@"); [ ${#SCENARIOS[@]} -eq 0 ] && SCENARIOS=($ALL)
for s in "${SCENARIOS[@]}"; do
	declare -F "s_$s" >/dev/null || { echo "unknown scenario: $s (see --list)"; FAILS=$((FAILS+1)); continue; }
	"s_$s"
done
tmux kill-session -t $T 2>/dev/null
rm -rf "$S" 2>/dev/null || { sleep 1; rm -rf "$S"; }
[ $FAILS -eq 0 ] && echo "ALL OK" || { echo "$FAILS FAILED"; exit 1; }
