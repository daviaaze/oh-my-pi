/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import {
	type JobsPanelDetail,
	JobsPanel,
	type JobsPanelJob,
	type JobsPanelSnapshot,
	type JobsPanelSource,
} from "../../../../src/ui/overlays/pickers/jobs-panel";
import type { JobWidgetView } from "../../../../src/tools/details/job-widget";
import type { ShellStream } from "../../../../src/tools/shell-steps";
import { type Driver, keyFromRaw, nodeAtKeypath, pickerSuite } from "./harness";

// The capture's own clock (its cases ran in order: `jobs` moved it 1.5s for the rest).
const NOW = 1_900_000_000_000;

const modelEval: JobWidgetView = {
	title: "eval · tests passed per model",
	headline: { text: "71/90", label: "passed" },
	blocks: [
		{
			kind: "bars",
			label: "tests passed",
			max: 30,
			items: [
				{ label: "opus-4.5", value: 26, text: "26/30", tone: "success" },
				{ label: "gpt-5.1", value: 24, text: "24/30" },
				{ label: "gemini-3-pro", value: 21, text: "21/30", tone: "warning" },
			],
		},
	],
	state: "live",
	updatedAt: 1_700_000_001_000,
};

const JOBS: JobsPanelSnapshot = {
	rootId: "root",
	running: [
		{
			id: "task-1",
			type: "task",
			status: "running",
			label: "Audit credits",
			agentId: "CreditAudit",
			startTime: NOW - 5_000,
			ownerId: "root",
			intent: "Audit the credit ledger for drift",
			caption: "Reads every ledger row and compares totals; ends when all match.",
		},
		{ id: "bash-1", type: "bash", status: "running", label: "cargo test --workspace", startTime: NOW - 2_000 },
		{
			id: "bash-sub",
			type: "bash",
			status: "running",
			label: "ls -la /very/long/path/ünïcödé",
			startTime: NOW - 2_000,
			ownerId: "CreditAudit",
		},
	],
	recent: [
		{ id: "bash-2", type: "bash", status: "failed", label: "bun lint", startTime: NOW - 9_000, endTime: NOW - 8_000 },
		{
			id: "bash-3",
			type: "bash",
			status: "completed",
			label: "echo hi",
			startTime: NOW - 99_000,
			endTime: NOW - 98_000,
		},
	],
	agents: [{ id: "CreditAudit", parentId: "root" }],
};

const GROUPED_JOBS: JobsPanelSnapshot = {
	rootId: "root",
	agents: [
		{ id: "Verify", parentId: "root" },
		{ id: "Audit", parentId: "root" },
	],
	running: [
		{ id: "main", type: "bash", status: "running", label: "run suite", startTime: NOW - 10_000, ownerId: "root" },
		{ id: "verify", type: "bash", status: "running", label: "check diff", startTime: NOW - 7_000, ownerId: "Verify" },
		{
			id: "audit-1",
			type: "bash",
			status: "running",
			label: "read ledger",
			startTime: NOW - 2_000,
			ownerId: "Audit",
		},
		{
			id: "audit-2",
			type: "bash",
			status: "running",
			label: "sort ledger",
			startTime: NOW - 1_000,
			ownerId: "Audit",
		},
	],
	recent: [],
};

const LIST_PATH = "split/master/jobs";

function withGroupedJobs(check: (root: UiNode, list: () => UiNode, cancelled: string[]) => void): void {
	createRoot(dispose => {
		try {
			const cancelled: string[] = [];
			const source: JobsPanelSource = {
				load: () => GROUPED_JOBS,
				inspect: () => undefined,
				cancel: id => void cancelled.push(id),
				close() {},
			};
			const [root] = resolveChildren(<JobsPanel source={source} selected="audit-2" now={() => NOW} />)();
			if (!root) throw new Error("missing jobs panel");
			const list = (): UiNode => {
				const node = nodeAtKeypath(root, LIST_PATH);
				if (!node) throw new Error("missing jobs list");
				return node;
			};
			check(root, list, cancelled);
		} finally {
			dispose();
		}
	});
}

test("describes subagents without task jobs as plain headings in tree order", () => {
	withGroupedJobs((_root, list) => {
		const theme = currentTheme();
		const branch = theme.symbols.symbol("tree.branch");
		const last = theme.symbols.symbol("tree.last");
		expect(describeTree(list(), staticEnvironment(theme))).toEqual({
			k: "list",
			key: "jobs",
			p: { selected: "audit-2", max: { lines: 12 }, actions: { click: "select", dblclick: "activate" } },
			c: [
				{
					k: "text",
					key: expect.any(String),
					p: { role: "omp.jobs.group", spans: [{ t: "Audit" }], wrap: "none" },
				},
				expect.objectContaining({
					k: "item",
					key: "audit-1",
					p: expect.objectContaining({
						label: [
							{ t: `${branch} `, s: "mono dim" },
							{ t: "read ledger", s: "mono" },
						],
					}),
				}),
				expect.objectContaining({ k: "item", key: "audit-2" }),
				{
					k: "text",
					key: expect.any(String),
					p: { role: "omp.jobs.group", spans: [{ t: "Verify" }], wrap: "none" },
				},
				expect.objectContaining({
					k: "item",
					key: "verify",
					p: expect.objectContaining({
						label: [
							{ t: `${last} `, s: "mono dim" },
							{ t: "check diff", s: "mono" },
						],
					}),
				}),
				expect.objectContaining({ k: "item", key: "main" }),
			],
		});
	});
});

test("moves selection across a painted heading and keeps row actions keyed by job", () => {
	withGroupedJobs((root, list, cancelled) => {
		const theme = currentTheme();
		const env = staticEnvironment(theme);
		const branch = theme.symbols.symbol("tree.branch");
		const last = theme.symbols.symbol("tree.last");
		const at = `${theme.symbols.symbol("nav.cursor")} `;
		const run = theme.symbols.symbol("status.running");
		const bash = `${theme.symbols.symbol("format.bracketLeft")}bash${theme.symbols.symbol("format.bracketRight")}`;
		// One card per job, a heading above its subagent's first card; ANSI, rules, header, hint and blank rows dropped.
		const groupRows = () =>
			paintNode(env, root, 80)
				.rows.map(row =>
					row
						.replace(/\x1b\[[0-9;]*m/g, "")
						.replace(/ {2,}/g, " ")
						.trimEnd(),
				)
				.filter(row => row.trim() !== "" && !/^─+$/.test(row.trim()) && !/Background jobs|esc close/.test(row));
		expect(groupRows()).toEqual([
			" Audit",
			` ${branch} ${run} ${bash} read ledger audit-1 2.0s`,
			`${at}${last} ${run} ${bash} sort ledger audit-2 1.0s`,
			" Verify",
			` ${last} ${run} ${bash} check diff verify 7.0s`,
			` ${run} ${bash} run suite main 10.0s`,
		]);

		bubbleKey([root], keyFromRaw("\x1b[B"));
		expect(groupRows()).toEqual([
			" Audit",
			` ${branch} ${run} ${bash} read ledger audit-1 2.0s`,
			` ${last} ${run} ${bash} sort ledger audit-2 1.0s`,
			" Verify",
			`${at}${last} ${run} ${bash} check diff verify 7.0s`,
			` ${run} ${bash} run suite main 10.0s`,
		]);

		expect(bubbleEvent(pathTo([root], list()), { type: "activate", key: LIST_PATH, item: "main" })).toBe(true);
		expect(groupRows()[5]).toBe(`${at}${run} ${bash} run suite main 10.0s`);
		bubbleKey([root], keyFromRaw("x"));
		expect(cancelled).toEqual(["main"]);
	});
});

test("Enter opens a card's detail in the terminal sheet and Esc steps back before closing", () => {
	let closed = 0;
	const source: JobsPanelSource = {
		load: () => JOBS,
		inspect: id => ({ pids: [], cwd: "/work", output: `${id} output\n` }),
		close: () => void closed++,
	};
	const { root, dispose } = mountPanel(source, "bash-1");
	try {
		expect(propOf(root, "term")).toMatchObject({ mode: "cards" });
		bubbleKey([root], keyFromRaw("\r"));
		expect(propOf(root, "term")).toMatchObject({ mode: "detail" });
		bubbleKey([root], keyFromRaw("l"));
		bubbleKey([root], keyFromRaw("\x1b"));
		expect(propOf(root, "term")).toMatchObject({ mode: "detail" });
		bubbleKey([root], keyFromRaw("\x1b"));
		expect(propOf(root, "term")).toMatchObject({ mode: "cards" });
		expect(closed).toBe(0);
		bubbleKey([root], keyFromRaw("\x1b"));
		expect(closed).toBe(1);
	} finally {
		dispose();
	}
});

function mountPanel(source: JobsPanelSource, selected: string): { root: UiNode; dispose: () => void } {
	let root: UiNode | undefined;
	let stop = (): void => {};
	createRoot(dispose => {
		stop = dispose;
		root = resolveChildren(<JobsPanel source={source} selected={selected} now={() => NOW} />)()[0];
	});
	if (!root) throw new Error("missing jobs panel");
	return { root, dispose: stop };
}

const outputHeight = (root: UiNode): unknown => describeTree(root, staticEnvironment(currentTheme()));

test("l toggles the tall log view (Esc steps back before closing); f opens the task's subagent", () => {
	const focused: string[] = [];
	let closed = 0;
	const source: JobsPanelSource = {
		load: () => JOBS,
		inspect: id => ({ pids: [], cwd: "/work", output: `${id} output\n` }),
		focusAgent: id => void focused.push(id),
		close: () => void closed++,
	};
	const { root, dispose } = mountPanel(source, "task-1");
	try {
		const before = JSON.stringify(outputHeight(root));
		expect(before).toContain("16lines");
		bubbleKey([root], keyFromRaw("l"));
		expect(JSON.stringify(outputHeight(root))).toContain("40lines");
		bubbleKey([root], keyFromRaw("\x1b"));
		expect(closed).toBe(0);
		expect(JSON.stringify(outputHeight(root))).toContain("16lines");
		bubbleKey([root], keyFromRaw("f"));
		expect(focused).toEqual(["CreditAudit"]);
		expect(closed).toBe(1);
	} finally {
		dispose();
	}
});

test("f does nothing on a job without a subagent", () => {
	const focused: string[] = [];
	const source: JobsPanelSource = {
		load: () => JOBS,
		inspect: () => undefined,
		focusAgent: id => void focused.push(id),
		close() {},
	};
	const { root, dispose } = mountPanel(source, "bash-1");
	try {
		bubbleKey([root], keyFromRaw("f"));
		expect(focused).toEqual([]);
	} finally {
		dispose();
	}
});

test("the log view reads the whole output from the spill file; the details view keeps the inline tail", () => {
	const asked: string[] = [];
	const source: JobsPanelSource = {
		load: () => JOBS,
		inspect: () => ({ pids: [], output: "inline tail\n", logPath: "/tmp/job.log" }),
		fullLog: path => {
			asked.push(path);
			return "whole history\ninline tail\n";
		},
		close() {},
	};
	const { root, dispose } = mountPanel(source, "bash-1");
	try {
		expect(JSON.stringify(outputHeight(root))).not.toContain("whole history");
		expect(asked).toEqual([]);
		bubbleKey([root], keyFromRaw("l"));
		expect(JSON.stringify(outputHeight(root))).toContain("whole history");
		expect(asked).toEqual(["/tmp/job.log"]);
		bubbleKey([root], keyFromRaw("l"));
		expect(JSON.stringify(outputHeight(root))).not.toContain("whole history");
	} finally {
		dispose();
	}
});

function findAll(root: UiNode, match: (node: UiNode) => boolean, out: UiNode[] = []): UiNode[] {
	if (match(root)) out.push(root);
	for (const child of root.children()) findAll(child, match, out);
	return out;
}

const propOf = (node: UiNode | undefined, name: string): unknown =>
	node ? Reflect.get(node.props(), name) : undefined;

const withRole = (root: UiNode, role: string): UiNode[] => findAll(root, node => propOf(node, "role") === role);

/** The log view's output pane, line by line. */
const paneLines = (root: UiNode): string[] =>
	String(propOf(withRole(root, "omp.jobs.output")[0], "text") ?? "").split("\n");

const roleText = (root: UiNode, role: string): unknown => propOf(withRole(root, role)[0], "text");

const numbered = (count: number): string => Array.from({ length: count }, (_, i) => `line ${i}`).join("\n");

/** A running bash job whose output the test grows, and the panel in its log view. */
function mountLog(initial: string): { root: UiNode; dispose: () => void; write: (more: string) => void } {
	let output = initial;
	const refresh = signal(0);
	const source: JobsPanelSource = {
		load: () => JOBS,
		inspect: () => ({ pids: [], output }),
		close() {},
	};
	let root: UiNode | undefined;
	let stop = (): void => {};
	createRoot(dispose => {
		stop = dispose;
		root = resolveChildren(<JobsPanel source={source} selected="bash-1" refresh={refresh} now={() => NOW} />)()[0];
	});
	if (!root) throw new Error("missing jobs panel");
	bubbleKey([root], keyFromRaw("l"));
	return {
		root,
		dispose: stop,
		write(more) {
			output += more;
			refresh.set(refresh() + 1);
		},
	};
}

const press = (root: UiNode, ...raws: string[]): void => {
	for (const raw of raws) bubbleKey([root], keyFromRaw(raw));
};

test("the log view shows the newest 40 lines while following", () => {
	const { root, dispose } = mountLog(`${numbered(100)}\n`);
	try {
		const lines = paneLines(root);
		expect(lines).toHaveLength(40);
		expect(lines[0]).toBe("line 60");
		expect(lines.at(-1)).toBe("line 99");
	} finally {
		dispose();
	}
});

test("/ searches the log: match i/N, n and N jump between matches and scroll the pane to them", () => {
	const lines = Array.from({ length: 100 }, (_, i) => (i % 25 === 5 ? `Error in step ${i}` : `line ${i}`));
	const { root, dispose } = mountLog(`${lines.join("\n")}\n`);
	try {
		press(root, "/", "e", "R", "r", "o", "r");
		// Case-insensitive; the first match (line 5) is marked and scrolled into the window.
		expect(roleText(root, "omp.jobs.matches")).toBe("match 1/4");
		expect(paneLines(root)[0]).toBe("  line 0");
		expect(paneLines(root)).toContain("› Error in step 5");
		press(root, "\r");
		press(root, "n");
		expect(roleText(root, "omp.jobs.matches")).toBe("match 2/4");
		expect(paneLines(root)).toContain("› Error in step 30");
		expect(paneLines(root)).not.toContain("  Error in step 5");
		press(root, "n", "n");
		expect(roleText(root, "omp.jobs.matches")).toBe("match 4/4");
		expect(paneLines(root)).toContain("› Error in step 80");
		// Wraps around both ways.
		press(root, "n");
		expect(roleText(root, "omp.jobs.matches")).toBe("match 1/4");
		press(root, "N");
		expect(roleText(root, "omp.jobs.matches")).toBe("match 4/4");
		expect(paneLines(root)).toContain("› Error in step 80");
	} finally {
		dispose();
	}
});

test("a query that matches nothing says so; ANSI styling is not searched", () => {
	const { root, dispose } = mountLog("\x1b[31mred\x1b[0m alert\nplain\n");
	try {
		press(root, "/", "r", "e", "d", " ", "a");
		expect(roleText(root, "omp.jobs.matches")).toBe("match 1/1");
		press(root, "x", "q");
		expect(roleText(root, "omp.jobs.matches")).toBe("no matches");
		expect(paneLines(root)).toEqual(["\x1b[31mred\x1b[0m alert", "plain"]);
	} finally {
		dispose();
	}
});

test("Esc clears the query first, then steps out of the log view", () => {
	let closed = 0;
	const source: JobsPanelSource = {
		load: () => JOBS,
		inspect: () => ({ pids: [], output: `${numbered(50)}\n` }),
		close: () => void closed++,
	};
	const { root, dispose } = mountPanel(source, "bash-1");
	try {
		press(root, "l", "/", "1", "2");
		expect(roleText(root, "omp.jobs.matches")).toBe("match 1/1");
		// Typing: Esc drops the query and the input.
		press(root, "\x1b");
		expect(withRole(root, "omp.jobs.matches")).toHaveLength(0);
		expect(JSON.stringify(outputHeight(root))).toContain("40lines");
		// A committed query is cleared by the next Esc, not the view left.
		press(root, "/", "3", "\r");
		expect(withRole(root, "omp.jobs.matches")).toHaveLength(1);
		press(root, "\x1b");
		expect(withRole(root, "omp.jobs.matches")).toHaveLength(0);
		expect(JSON.stringify(outputHeight(root))).toContain("40lines");
		press(root, "\x1b");
		expect(JSON.stringify(outputHeight(root))).toContain("16lines");
		expect(closed).toBe(0);
		press(root, "\x1b");
		expect(closed).toBe(1);
	} finally {
		dispose();
	}
});

test("typing in the query does not trigger the log view's other keys", () => {
	const cancelled: string[] = [];
	const source: JobsPanelSource = {
		load: () => JOBS,
		inspect: () => ({ pids: [], output: "x marks the spot\n" }),
		cancel: id => void cancelled.push(id),
		close() {},
	};
	const { root, dispose } = mountPanel(source, "bash-1");
	try {
		press(root, "l", "/", "x", "l", " ", "m");
		expect(cancelled).toEqual([]);
		expect(JSON.stringify(outputHeight(root))).toContain("40lines");
		expect(roleText(root, "omp.jobs.matches")).toBe("no matches");
	} finally {
		dispose();
	}
});

test("m shows only the lines with the query; n and N walk those lines", () => {
	const { root, dispose } = mountLog("alpha 1\nbeta 2\nalpha 3\ngamma 4\nalpha 5\n");
	try {
		press(root, "/", "a", "l", "p", "h", "a", "\r");
		expect(paneLines(root)).toHaveLength(5);
		press(root, "m");
		expect(paneLines(root)).toEqual(["› alpha 1", "  alpha 3", "  alpha 5"]);
		expect(roleText(root, "omp.jobs.matches")).toBe("match 1/3");
		press(root, "n");
		expect(paneLines(root)).toEqual(["  alpha 1", "› alpha 3", "  alpha 5"]);
		press(root, "m");
		expect(paneLines(root)).toHaveLength(5);
		expect(paneLines(root)).toContain("› alpha 3");
		// Filtering for something absent leaves nothing to show.
		press(root, "/", "z", "\r");
		press(root, "m");
		expect(withRole(root, "omp.jobs.nooutput")[0]?.props()).toMatchObject({ text: "No lines match" });
	} finally {
		dispose();
	}
});

test("Space pauses the tail with a new-lines count; End and Space follow again", () => {
	const { root, dispose, write } = mountLog(`${numbered(100)}\n`);
	try {
		expect(withRole(root, "omp.jobs.paused")).toHaveLength(0);
		press(root, " ");
		expect(roleText(root, "omp.jobs.paused")).toBe("Paused");
		write("line 100\nline 101\n");
		// The held window does not move; the indicator counts what was written since.
		expect(paneLines(root).at(-1)).toBe("line 99");
		expect(roleText(root, "omp.jobs.paused")).toBe("Paused · 2 new lines");
		write("line 102\n");
		expect(roleText(root, "omp.jobs.paused")).toBe("Paused · 3 new lines");
		expect(paneLines(root).at(-1)).toBe("line 99");
		// End resumes on the live tail.
		press(root, "\x1b[F");
		expect(withRole(root, "omp.jobs.paused")).toHaveLength(0);
		expect(paneLines(root).at(-1)).toBe("line 102");
		// Space toggles, and one new line reads in the singular.
		press(root, " ");
		write("line 103\n");
		expect(roleText(root, "omp.jobs.paused")).toBe("Paused · 1 new line");
		press(root, " ");
		expect(paneLines(root).at(-1)).toBe("line 103");
	} finally {
		dispose();
	}
});

test("a paused window scrolls by pages and to the top; the pause button toggles it", () => {
	const { root, dispose } = mountLog(`${numbered(100)}\n`);
	try {
		press(root, "\x1b[5~");
		expect(roleText(root, "omp.jobs.paused")).toBe("Paused");
		expect(paneLines(root)[0]).toBe("line 21");
		press(root, "\x1b[5~");
		expect(paneLines(root)[0]).toBe("line 0");
		press(root, "\x1b[6~");
		expect(paneLines(root)[0]).toBe("line 39");
		press(root, "\x1b[H");
		expect(paneLines(root)[0]).toBe("line 0");
		bubbleEvent([root], { type: "action", key: "pause", act: "pause", mods: [] });
		expect(withRole(root, "omp.jobs.paused")).toHaveLength(0);
		expect(paneLines(root)[0]).toBe("line 60");
	} finally {
		dispose();
	}
});

test("leaving the log view drops its query, filter and pause", () => {
	const { root, dispose } = mountLog(`${numbered(100)}\n`);
	try {
		press(root, "/", "9", "\r", "m", " ");
		press(root, "l", "l");
		expect(withRole(root, "omp.jobs.matches")).toHaveLength(0);
		expect(withRole(root, "omp.jobs.paused")).toHaveLength(0);
		expect(paneLines(root)[0]).toBe("line 60");
	} finally {
		dispose();
	}
});

test("the terminal sheet's log status carries the query, matches and pause", () => {
	const { root, dispose, write } = mountLog("one\ntwo\nthree\n");
	try {
		const status = (pattern: RegExp): object => ({ detail: { log: { status: expect.stringMatching(pattern) } } });
		press(root, "/", "t");
		expect(propOf(root, "term")).toMatchObject(status(/^\/t│ · match 1\/2 · paused$/));
		press(root, "\r");
		write("four\n");
		expect(propOf(root, "term")).toMatchObject(status(/^\/t · match 1\/2 · paused, 1 new line$/));
		press(root, "m");
		expect(propOf(root, "term")).toMatchObject(status(/^\/t · match 1\/2 · filtered · paused, 1 new line$/));
	} finally {
		dispose();
	}
});

test("follows the log a running command redirects into until its own output takes over or the user picks it", () => {
	createRoot(dispose => {
		try {
			const clock = signal(NOW);
			let own = { text: "", modified: undefined as number | undefined };
			let logModified = NOW - 100;
			const job: JobsPanelJob = {
				id: "e2e",
				type: "bash",
				status: "running",
				label: "just e2e >/tmp/e2e.log 2>&1",
				startTime: NOW - 5_000,
			};
			const log = (): ShellStream => ({
				id: "file:1",
				kind: "file",
				producer: "just e2e >/tmp/e2e.log 2>&1",
				consumer: "/tmp/e2e.log",
				node: "1:0:15",
				bytes: 14,
				open: true,
				modified: logModified,
				tail: () => "e2e: 3 passed\n",
			});
			const source: JobsPanelSource = {
				load: () => ({ running: [job], recent: [] }),
				inspect: () => ({
					command: job.label,
					pids: [7],
					output: own.text,
					outputModified: own.modified,
					streams: [log()],
				}),
				close() {},
			};
			const [root] = resolveChildren(<JobsPanel source={source} refresh={clock} now={() => clock()} />)();
			if (!root) throw new Error("missing jobs panel");
			const env = staticEnvironment(currentTheme());
			const painted = () => paintNode(env, root, 80).rows.join("\n");

			expect(painted()).toContain("e2e: 3 passed");

			// The run's own output flows: it leads until the log is written after it.
			own = { text: "rebuilding\n", modified: NOW + 1_000 };
			clock.set(NOW + 1_200);
			expect(painted()).toContain("rebuilding");
			expect(painted()).not.toContain("e2e: 3 passed");

			logModified = NOW + 2_000;
			clock.set(NOW + 3_000);
			expect(painted()).toContain("e2e: 3 passed");

			// Picking Output from the source menu holds it while the log keeps flowing.
			bubbleEvent([root], { type: "action", key: "", act: "source:out", mods: [] });
			logModified = NOW + 4_000;
			clock.set(NOW + 4_500);
			expect(painted()).toContain("rebuilding");
			expect(painted()).not.toContain("e2e: 3 passed");
		} finally {
			dispose();
		}
	});
});

const LONG_COMMAND = Array.from({ length: 40 }, (_, i) => `echo step ${i} && sleep 1`).join("\n");
const DETAILS: Record<string, JobsPanelDetail> = {
	"task-1": { cwd: "/work", pids: [], widget: modelEval },
	"bash-1": {
		command: LONG_COMMAND,
		cwd: "/work",
		pids: [41, 42],
		output: `${Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")}\n\n`,
	},
	"bash-2": { command: "bun lint", cwd: "/work", pids: [], exitCode: 1, output: "1 error\n", artifactId: "77" },
	"bash-3": { command: "echo hi", pids: [], exitCode: 0, output: "" },
	"bash-sub": { command: "ls\t-la", pids: [], output: "\x1b[31mred\x1b[0m\n" },
};

pickerSuite({
	dir: "overlays/jobs-panel",
	mount(caseName) {
		const clock = signal(caseName === "jobs" ? NOW : NOW + 1_500);
		const refresh = signal(0);
		let evicted = false;
		const load = (): JobsPanelSnapshot =>
			caseName === "empty" ? { running: [], recent: [] } : evicted ? { ...JOBS, recent: [] } : JOBS;
		const source: JobsPanelSource = {
			load,
			inspect: id => DETAILS[id],
			...(caseName === "read-only-selected" ? {} : { cancel() {} }),
			close() {},
		};
		const selected =
			caseName === "read-only-selected" ? "bash-sub" : caseName === "evicted-held" ? "bash-2" : undefined;
		const action =
			(act: string, key = "") =>
			(d: Driver) =>
				void d.emit({ type: "action", key, act, mods: [] });
		return {
			view: () => <JobsPanel source={source} selected={selected} refresh={refresh} now={() => clock()} />,
			focus: d => d.root,
			steps: {
				"select bash-2": d => void d.emit({ type: "select", key: "split/master/jobs", item: "bash-2" }),
				"time +1.5s": () => {
					clock.set(clock() + 1_500);
				},
				follow: action("follow"),
				"source pick": action("source:output"),
				"select bash-1": d => void d.emit({ type: "activate", key: "split/master/jobs", item: "bash-1" }),
				cancel: action("cancel"),
				"command event": action("view:steps"),
				evict: () => {
					evicted = true;
					refresh.set(refresh() + 1);
				},
				down: d => d.press("\x1b[B"),
			},
		};
	},
});
