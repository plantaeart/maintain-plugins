/**
 * A checkbox list for `ctx.ui.custom`, in the spirit of system-prompt-switch's
 * /sps-select. Pure on purpose: omp 19 rejects any pi-tui import, so the host
 * hands in everything this needs (render trigger, theme, completion).
 *
 * Every row starts ticked; the result is the ticked ids, or `undefined` when
 * the user cancelled (an empty array means "ticked nothing", a different answer).
 */
export interface ChecklistRow {
	id: string;
	label: string;
}

export interface ChecklistOptions {
	title: string;
	rows: ChecklistRow[];
	/** Read-only lines under the list, e.g. what is waiting for a restart. */
	note?: string[];
}

export interface ChecklistTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

export interface Checklist {
	render(width: number): string[];
	handleInput(data: string): void;
	invalidate(): void;
}

const MAX_VISIBLE = 12;
const HINT = "↑/↓: Move · Space: Toggle · a: All/None · Enter/Ctrl+S: Update · Esc: Cancel";

type Key = "up" | "down" | "toggle" | "all" | "confirm" | "cancel";

/**
 * shortcut: unmodified keys in legacy, application-mode and Kitty encodings
 * (`CSI code ; mods : event u`, arrows as `CSI 1 ; mods : event A/B`); Kitty key
 * releases are dropped, modifyOtherKeys is not decoded. Upgrade if a terminal needs it.
 */
function keyOf(data: string): Key | undefined {
	switch (data) {
		case "\x1b[A":
		case "\x1bOA":
		case "k":
			return "up";
		case "\x1b[B":
		case "\x1bOB":
		case "j":
			return "down";
		case " ":
			return "toggle";
		case "a":
			return "all";
		case "\r":
		case "\n":
		case "\x13":
			return "confirm";
		case "\x1b":
			return "cancel";
	}
	// eslint-disable-next-line no-control-regex
	const kitty = /^\x1b\[(\d+)(?:;(\d+)(?::(\d))?)?([uAB])$/.exec(data);
	if (!kitty) return undefined;
	const [, code, mods = "1", event, final] = kitty; // modifier 1 means none
	if (event === "3") return undefined; // release
	if (final === "A" || final === "B") {
		return code === "1" && mods === "1" ? (final === "A" ? "up" : "down") : undefined;
	}
	if (mods === "1") return { "13": "confirm", "27": "cancel", "32": "toggle" }[code ?? ""] as Key | undefined;
	if (code === "115" && mods === "5") return "confirm"; // Ctrl+S
	return undefined;
}

export function createChecklist(
	options: ChecklistOptions,
	requestRender: () => void,
	theme: ChecklistTheme,
	done: (selected: string[] | undefined) => void,
): Checklist {
	const { rows, note = [] } = options;
	const ticked = new Set(rows.map((row) => row.id));
	let index = 0;

	// Cut before styling: escape codes added by the theme must stay whole.
	const fit = (text: string, width: number) => [...text].slice(0, Math.max(0, width)).join("");

	return {
		render(width) {
			const start = index >= MAX_VISIBLE ? index - MAX_VISIBLE + 1 : 0;
			const end = Math.min(rows.length, start + MAX_VISIBLE);
			const dim = (text: string) => theme.fg("dim", fit(text, width));
			const lines = [theme.bold(theme.fg("accent", fit(options.title, width)))];
			if (start > 0) lines.push(dim("  ▲ ..."));
			for (let i = start; i < end; i++) {
				const row = rows[i]!;
				const line = fit(`${i === index ? "> " : "  "}${ticked.has(row.id) ? "[✓]" : "[ ]"} ${row.label}`, width);
				lines.push(i === index ? theme.bold(theme.fg("accent", line)) : ticked.has(row.id) ? theme.fg("success", line) : line);
			}
			if (end < rows.length) lines.push(dim("  ▼ ..."));
			for (const line of note) lines.push(dim(line));
			lines.push(dim(HINT));
			return lines;
		},

		handleInput(data) {
			const key = keyOf(data);
			if (key === "confirm") return done(rows.filter((row) => ticked.has(row.id)).map((row) => row.id));
			if (key === "cancel") return done(undefined);
			if (key === "up" || key === "down") {
				index = (index + (key === "up" ? -1 : 1) + rows.length) % rows.length;
			} else if (key === "toggle") {
				const id = rows[index]!.id;
				if (!ticked.delete(id)) ticked.add(id);
			} else if (key === "all") {
				const all = ticked.size === rows.length;
				for (const row of rows) {
					if (all) ticked.delete(row.id);
					else ticked.add(row.id);
				}
			} else {
				return;
			}
			requestRender();
		},

		invalidate() {},
	};
}
