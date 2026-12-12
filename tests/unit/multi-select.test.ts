import { describe, expect, it } from "bun:test";
import { createChecklist } from "../../src/core/multi-select";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ESC = "\x1b";
const ENTER = "\r";
const CTRL_S = "\x13";

function open(labels: string[], note?: string[]) {
	const results: Array<string[] | undefined> = [];
	const rows = labels.map((label) => ({ id: label, label }));
	const list = createChecklist({ title: "Pick", rows, note }, () => {}, theme, (r) => results.push(r));
	return { list, results };
}

describe("createChecklist", () => {
	it("starts with every row ticked and returns them all on Enter", () => {
		const { list, results } = open(["a", "b", "c"]);
		list.handleInput(ENTER);
		expect(results).toEqual([["a", "b", "c"]]);
	});

	it("Space unticks the row under the cursor, and only that row", () => {
		const { list, results } = open(["a", "b", "c"]);
		list.handleInput(DOWN);
		list.handleInput(" ");
		list.handleInput(CTRL_S);
		expect(results).toEqual([["a", "c"]]);
	});

	it("also understands the Kitty-protocol encoding omp enables", () => {
		const { list, results } = open(["a", "b"]);
		list.handleInput("\x1b[32u"); // space
		list.handleInput("\x1b[13u"); // enter
		expect(results).toEqual([["b"]]);
	});

	it("understands Kitty keys that report modifier 1 and an event type", () => {
		const { list, results } = open(["a", "b", "c"]);
		list.handleInput("\x1b[1;1:1B"); // down, press
		list.handleInput("\x1b[32;1:1u"); // space, press
		list.handleInput("\x1b[32;1:3u"); // space, release: must not toggle back
		list.handleInput("\x1b[13;1u"); // enter, modifier 1 means none
		expect(results).toEqual([["a", "c"]]);
	});

	it("does not treat a modified key as a plain one", () => {
		const { list, results } = open(["a"]);
		list.handleInput("\x1b[13;2u"); // shift+enter
		list.handleInput("\x1b[27;5u"); // ctrl+esc
		expect(results).toEqual([]);
	});

	it("`a` unticks everything when all are ticked, then ticks everything again", () => {
		const { list, results } = open(["a", "b"]);
		list.handleInput("a");
		list.handleInput(ENTER);
		list.handleInput("a");
		list.handleInput(ENTER);
		expect(results).toEqual([[], ["a", "b"]]);
	});

	it("Esc cancels with undefined, not an empty selection", () => {
		const { list, results } = open(["a"]);
		list.handleInput(ESC);
		expect(results).toEqual([undefined]);
	});

	it("wraps the cursor in both directions", () => {
		const { list, results } = open(["a", "b", "c"]);
		list.handleInput(UP); // wraps to c
		list.handleInput(" ");
		list.handleInput(DOWN); // wraps to a
		list.handleInput(" ");
		list.handleInput(ENTER);
		expect(results).toEqual([["b"]]);
	});

	it("shows ticks, the cursor and the note, and never exceeds the width", () => {
		const { list } = open(["plugin-a: 1 -> 2", "plugin-b: 1 -> 2"], ["waiting: plugin-c"]);
		list.handleInput(" ");
		const lines = list.render(12);
		expect(lines.some((l) => l.startsWith("> [ ]"))).toBe(true);
		expect(lines.some((l) => l.startsWith("  [✓]"))).toBe(true);
		expect(lines.every((l) => [...l].length <= 12)).toBe(true);
		expect(list.render(60).join("\n")).toContain("waiting: plugin-c");
	});

	it("scrolls a long list around the cursor with ▲/▼ markers", () => {
		const { list } = open(Array.from({ length: 30 }, (_, i) => `p${i}`));
		expect(list.render(40).join("\n")).toContain("▼");
		for (let i = 0; i < 20; i++) list.handleInput(DOWN);
		const text = list.render(40).join("\n");
		expect(text).toContain("▲");
		expect(text).toContain("p20");
		expect(text).not.toContain("p0 ");
	});
});
