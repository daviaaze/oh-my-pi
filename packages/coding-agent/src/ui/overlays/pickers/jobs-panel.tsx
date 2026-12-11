/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The jobs pill's sheet: the background jobs of the viewed agent and its
 * subagents as a tree (a task job heads the jobs its subagent started) beside
 * the selected job's detail, and a Close action.
 *
 * The detail leads with a status line (pill, live elapsed, type · id, Cancel
 * job while it runs and the sheet may cancel), then what the job is for (a
 * task's intent and caption) or the command it runs, its facts, its live
 * widget, and its output: the run's own output, or — for a traced command —
 * the output of a step the user picked in the command's step view or a pipe
 * or file it writes, chosen from the source menu. Until the user picks one,
 * the pane follows where the command writes now: `just e2e > e2e.log 2>&1`
 * shows `e2e.log` while the run's own output stays quiet.
 *
 * The log view (`l`) gives the output a tall window of lines that follows the
 * tail while the job runs. Space pauses it on what is on screen (a count of
 * the lines written since shows) and End, or Space again, follows again;
 * PageUp/PageDown/Home scroll a paused window. `/` searches (`match i/N`, `n`/`N`
 * jump between matches, Esc clears the query before it leaves the view) and
 * `m` shows only the matching lines.
 *
 * The sheet reads the session through {@link JobsPanelSource} whenever
 * `refresh` changes (the host ticks it while the sheet is open). A selected
 * job the session evicts stays listed until the selection moves.
 *
 * The terminal draws the list and the selected job's facts as plain rows
 * (look `omp.jobs.sheet`, `src/ui/styles/pickers/jobs.ts`).
 */
import { type Accessor, computed, type JSXNode, type KeyEvent, signal, untrack } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { ShellVisualization } from "@oh-my-pi/pi-natives";
import type {
	ShellTrace,
	ShellVizLayer,
	ShellVizPreferences,
	ShellVizPresentation,
	TspKvProps,
	TspMenuProps,
	TspSpan,
	TspTone,
} from "@oh-my-pi/pi-wire";
import type { JobWidgetView } from "../../../tools/details/job-widget";
import type { ShellStream } from "../../../tools/shell-steps";
import { defaultShellVizPreferences, readShellPresentation } from "../../../tools/shell-viz";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import {
	buildJobTree,
	type JobTreeAgent,
	type JobTreeRow,
	jobTreeGuide,
} from "../../../modes/view-model/overlays/job-tree";
import { JOBS_LOG_LINES, type JobsSheetTerm, type JobsTermDetail, type JobsTermRow } from "../../styles/pickers/jobs";
import { JobWidget } from "../../tools/jobs/widget";
import { stableKey } from "./format";
import type { SheetAttributes } from "../sheet";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { ActionButton, QuietButton } from "../panels/common";
import { editLine, type LineState } from "../settings/line-edit";

/** Jobs whose widget and output the terminal cards read per refresh. */
const CARD_JOBS = 12;
/** Output lines a terminal card previews. */
const CARD_PREVIEW_LINES = 2;

/** One async job as the session snapshots it. */
export interface JobsPanelJob {
	readonly id: string;
	readonly type: string;
	readonly status: "running" | "completed" | "failed" | "cancelled";
	readonly label: string;
	/** What the job is for, in the model's words. */
	readonly intent?: string;
	/** One line on what a command does and when it ends. */
	readonly caption?: string;
	readonly startTime: number;
	readonly endTime?: number;
	/** Registry id of the agent that owns the job. */
	readonly ownerId?: string;
	/** Registry id of the subagent a task job runs. */
	readonly agentId?: string;
}

/** Running and recently settled jobs of an agent and its subagents. */
export interface JobsPanelSnapshot {
	readonly running: readonly JobsPanelJob[];
	readonly recent: readonly JobsPanelJob[];
	/** The agent the sheet is for: its jobs sit at the top level. */
	readonly rootId?: string;
	/** Subagents owning listed jobs, with the ancestors linking them to the root. */
	readonly agents?: readonly JobTreeAgent[];
}

/** What the sheet shows about the selected job beyond its row. */
export interface JobsPanelDetail {
	readonly command?: string;
	readonly cwd?: string;
	readonly pids: readonly number[];
	readonly exitCode?: number;
	/** Output tail while running; the final text once settled. */
	readonly output?: string;
	/** Milliseconds since the UNIX epoch the command last wrote `output`. */
	readonly outputModified?: number;
	/** Artifact holding the full output when `output` is cut. */
	readonly artifactId?: string;
	/** File the full output spills to once it outgrows `output`. */
	readonly logPath?: string;
	/** A task job's subagent transcript (bounded); shown as the job's output in place of its progress text. */
	readonly transcript?: string;
	readonly widget?: JobWidgetView;
	/** The command's shell trace: the command is drawn as its steps, the running one marked. */
	readonly trace?: ShellTrace;
	/** Where the command writes besides its own output (pipes, redirected files), oldest first. */
	readonly streams?: readonly ShellStream[];
}

/** The session behind the sheet. */
export interface JobsPanelSource {
	load(): JobsPanelSnapshot;
	/** The job's detail; undefined once the job is gone. */
	inspect(id: string): JobsPanelDetail | undefined;
	/** Cancel a running job; omitted by a read-only sheet. */
	cancel?(id: string): void;
	/** Open the subagent a task job runs as the focused view; omitted when no subagent view applies. */
	focusAgent?(agentId: string): void;
	/**
	 * The whole output of a job that spilled to `path` (see {@link JobsPanelDetail.logPath}), as far as read
	 * so far; undefined until the first read finishes. Omitted when the host cannot read the file.
	 */
	fullLog?(path: string): string | undefined;
	close(): void;
}

export interface JobsPanelProps {
	readonly source: JobsPanelSource;
	/** The job selected at open (when listed). */
	readonly selected?: string;
	/** Read the session again whenever this changes. */
	readonly refresh?: Accessor<unknown>;
	/** Wall clock (ms); default `Date.now`. */
	readonly now?: () => number;
}

const STATUS_LABEL: Record<JobsPanelJob["status"], string> = {
	running: "Running",
	completed: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
};

const STATUS_TONE: Record<JobsPanelJob["status"], TspTone> = {
	running: "pending",
	completed: "success",
	failed: "error",
	cancelled: "muted",
};

const STATUS_GLYPH: Record<JobsPanelJob["status"], TspSpan> = {
	running: { t: "●", fx: "pulse" },
	completed: { t: "✓" },
	failed: { t: "✕" },
	cancelled: { t: "⊘" },
};

const TYPE_ICON: Record<string, string> = { bash: "bash", task: "agent" };

/** Lines of the command shown before Expand. */
const COMMAND_PREVIEW_LINES = 6;
/** The run's own output among the output sources. */
const OWN_OUTPUT = "out";
/** A source written within this window reads as flowing. */
const FLOW_WINDOW_MS = 1_500;
/** Output pane height in the log view. */
const LOGS_HEIGHT = `${JOBS_LOG_LINES}lines`;
const SOURCE_ACT = "source:";
/** Key of the job list; its events arrive at this keypath. */
const LIST_KEY = "jobs";
const STEP_ACT = "select:";

/** How long the job ran (running: so far). */
function jobAge(job: JobsPanelJob, now: number): number {
	return Math.max(0, (job.status === "running" ? now : (job.endTime ?? now)) - job.startTime);
}

function jobTitle(job: JobsPanelJob): string {
	return job.intent ?? job.label;
}

/** One output source: the run's own output, or a stream it writes. */
interface OutputSource {
	readonly id: string;
	readonly label: string;
	readonly detail?: string;
	/** Nothing written to it yet. */
	readonly empty: boolean;
	readonly open: boolean;
	readonly modified?: number;
	/** Execution node that writes it (a stream's producer). */
	readonly node?: string;
	/** Its newest text; undefined for binary data. Read for the shown source only. */
	tail(): string | undefined;
}

/** What the output pane shows: the source the user pinned, else the one the command writes now. */
interface ShownOutput {
	readonly source: OutputSource;
	/** The source's newest text; undefined for binary data. */
	readonly text: string | undefined;
	readonly sources: readonly OutputSource[];
	readonly pinned: boolean;
	/** Execution nodes the command highlights as writing the shown source. */
	readonly focus: readonly string[];
}

function outputSources(detail: JobsPanelDetail | undefined, running: boolean, full?: string): OutputSource[] {
	const output = full ?? detail?.transcript ?? detail?.output ?? "";
	const own: OutputSource = {
		id: OWN_OUTPUT,
		label: "Output",
		empty: output === "",
		open: running,
		modified: detail?.outputModified,
		tail: () => output,
	};
	const streams = (detail?.streams ?? []).map((stream): OutputSource => ({
		id: stream.id,
		label: stream.kind === "file" ? stream.consumer : `${stream.producer} | ${stream.consumer}`,
		detail: stream.kind === "file" ? `written by ${stream.producer}` : "pipe",
		empty: stream.bytes === 0,
		open: stream.open,
		modified: stream.modified || undefined,
		node: stream.node,
		tail: () => stream.tail(),
	}));
	return [own, ...streams];
}

/**
 * The source the unpinned pane follows: the run's own output while it flows,
 * else the open stream written last when that is newer than the own output
 * (`make > build.log`, or `cargo build 2>&1 | tail -3` until `tail` prints).
 * With no own output at all, a finished stream with text stands in for it too.
 */
function liveSource(sources: readonly OutputSource[], now: number): OutputSource {
	const own = sources[0]!;
	if (own.modified !== undefined && now - own.modified < FLOW_WINDOW_MS) return own;
	let live: OutputSource | undefined;
	for (let i = 1; i < sources.length; i++) {
		const source = sources[i]!;
		if (!source.open && (source.empty || !own.empty)) continue;
		if (!live || (source.modified ?? 0) > (live.modified ?? 0)) live = source;
	}
	if (!live || (!own.empty && (live.modified ?? 0) <= (own.modified ?? 0))) return own;
	return live;
}

/** Pin of the output pane: a source picked from the menu, or a step of the command. */
type OutputPin = { readonly source: string } | { readonly step: string };

function shownOutput(sources: readonly OutputSource[], pin: OutputPin | undefined, now: number): ShownOutput {
	const shown = (source: OutputSource, pinned: boolean, focus = source.node ? [source.node] : []): ShownOutput => ({
		source,
		text: source.tail(),
		sources,
		pinned,
		focus,
	});
	if (pin && "source" in pin) {
		const source = sources.find(entry => entry.id === pin.source);
		if (source) return shown(source, true);
	}
	if (pin && "step" in pin) {
		const stream = sources.find(entry => entry.node === pin.step);
		return shown(stream ?? sources[0]!, true, [pin.step]);
	}
	return shown(liveSource(sources, now), false);
}

/** The log view stopped following the tail: it shows a snapshot of the output from `top` on. */
interface LogHold {
	/** The output as it stood when the view stopped following. */
	readonly text: string;
	/** First line on screen. */
	readonly top: number;
}

/** What the log view shows of the output: a window of its lines, and the state of its controls. */
interface LogView {
	/** The lines on screen, the current match marked. */
	readonly text: string;
	/** The output the window is cut from (the snapshot while held). */
	readonly source: string;
	/** First line on screen, among the lines that pass the filter. */
	readonly top: number;
	/** Lines of the query's matches, among the lines that pass the filter. */
	readonly matches: readonly number[];
	/** The match `n`/`N` stand on (-1: no match). */
	readonly current: number;
	/** Held on a snapshot instead of following the tail. */
	readonly paused: boolean;
	/** Lines written since the hold. */
	readonly fresh: number;
	readonly query: LineState;
	/** The query is being typed. */
	readonly typing: boolean;
	/** Only lines with the query show. */
	readonly filter: boolean;
}

const NO_QUERY: LineState = { text: "", cursor: 0 };
/** Marks the current match among the lines on screen. */
const MATCH_MARK = "› ";

/** Lines of `text` (a trailing newline ends the last one). */
function logLines(text: string): string[] {
	if (text === "") return [];
	return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

/** How many lines {@link logLines} gives `text`, without cutting it. */
function countLines(text: string): number {
	if (text === "") return 0;
	let count = 1;
	for (let at = text.indexOf("\n"); at >= 0 && at < text.length - 1; at = text.indexOf("\n", at + 1)) count++;
	return count;
}

/** The window the log view shows of `live` (or of the snapshot `hold` kept of it). */
function logView(
	live: string,
	hold: LogHold | undefined,
	query: LineState,
	typing: boolean,
	filter: boolean,
	at: number,
): LogView {
	const source = hold ? hold.text : live;
	const lines = logLines(source);
	const needle = query.text.toLowerCase();
	const hits: number[] = [];
	if (needle !== "") {
		for (let i = 0; i < lines.length; i++) if (stripEscapes(lines[i]!).toLowerCase().includes(needle)) hits.push(i);
	}
	const filtering = filter && needle !== "";
	const visible = filtering ? hits.map(i => lines[i]!) : lines;
	const matches = filtering ? visible.map((_, i) => i) : hits;
	const tail = Math.max(0, visible.length - JOBS_LOG_LINES);
	const top = hold ? Math.min(hold.top, tail) : tail;
	const current = Math.min(at, matches.length - 1);
	const marked = current < 0 ? -1 : matches[current]!;
	const rows = visible.slice(top, top + JOBS_LOG_LINES);
	const shown =
		matches.length === 0 ? rows : rows.map((line, i) => `${top + i === marked ? MATCH_MARK : "  "}${line}`);
	return {
		text: shown.join("\n"),
		source,
		top,
		matches,
		current,
		paused: hold !== undefined,
		fresh: hold ? Math.max(0, countLines(live) - lines.length) : 0,
		query,
		typing,
		filter,
	};
}

function freshLabel(view: LogView): string {
	return `${view.fresh} new ${view.fresh === 1 ? "line" : "lines"}`;
}

function matchLabel(view: LogView): string {
	return view.matches.length === 0 ? "no matches" : `match ${view.current + 1}/${view.matches.length}`;
}

/** The log view's state on one line, for the terminal sheet. */
function logStatus(view: LogView): string {
	const { text, cursor } = view.query;
	const parts: string[] = [];
	if (view.typing) parts.push(`/${text.slice(0, cursor)}│${text.slice(cursor)}`);
	else if (text !== "") parts.push(`/${text}`);
	if (text !== "") parts.push(matchLabel(view));
	if (text !== "" && view.filter) parts.push("filtered");
	if (view.paused) parts.push(view.fresh > 0 ? `paused, ${freshLabel(view)}` : "paused");
	return parts.join(" · ");
}

/** The tree in display order and the jobs that can be selected. */
interface JobsView {
	readonly rows: readonly JobTreeRow<JobsPanelJob>[];
	readonly jobs: readonly JobsPanelJob[];
	readonly running: number;
	readonly recent: number;
}

/** Tern's sheet: a large centered one titled Background jobs. */
export const JOBS_SHEET: SheetAttributes = {
	role: "omp.overlay.jobs",
	size: "lg",
	anchor: "center",
	head: "Background jobs",
};

/** The jobs sheet. */
export function JobsPanel(props: JobsPanelProps): JSXNode {
	const { source } = props;
	const now = props.now ?? Date.now;
	const selectedId = signal<string | undefined>(props.selected);
	/** The selected job as last listed: kept while the session no longer lists it. */
	let held: JobsPanelJob | undefined;
	const pin = signal<OutputPin | undefined>(undefined);
	/** The terminal sheet shows the selected job's detail instead of the cards. */
	const open = signal(false);
	/** The log view is open: the output alone, tall. */
	const logs = signal(false);
	/** The log view's query, and whether it is being typed. */
	const query = signal<LineState>(NO_QUERY);
	const typing = signal(false);
	/** Only the lines with the query show. */
	const filter = signal(false);
	/** The match `n`/`N` stand on, among the query's matches. */
	const matchAt = signal(0);
	/** The log view holds still on a snapshot of the output (Space, a jump or a scroll) instead of following the tail. */
	const hold = signal<LogHold | undefined>(undefined);
	const preferences = signal<ShellVizPreferences>(defaultShellVizPreferences());

	const snapshot = computed(() => {
		props.refresh?.();
		return { jobs: source.load(), now: now() };
	});

	const view = computed((): JobsView => {
		const { jobs } = snapshot();
		const selected = selectedId();
		let running = [...jobs.running];
		let recent = [...jobs.recent];
		const listed = [...running, ...recent].find(job => job.id === selected);
		if (listed) held = listed;
		else if (held && held.id === selected) {
			if (held.status === "running") running = [...running, held];
			else recent = [...recent, held];
		}
		const rows = buildJobTree([...running, ...recent], jobs.agents ?? [], jobs.rootId);
		const selectable: JobsPanelJob[] = [];
		for (const row of rows) if (row.kind === "job") selectable.push(row.job);
		return { rows, jobs: selectable, running: running.length, recent: recent.length };
	});

	// Open on the requested job when listed, else the first.
	untrack(() => {
		const { jobs } = view();
		if (!jobs.some(job => job.id === selectedId())) selectedId.set(jobs[0]?.id);
	});

	const selectedJob = computed(() => {
		const id = selectedId();
		return view().jobs.find(job => job.id === id);
	});

	const detail = computed(() => {
		snapshot();
		const job = selectedJob();
		return job ? source.inspect(job.id) : undefined;
	});

	const clearQuery = (): void => {
		query.set(NO_QUERY);
		matchAt.set(0);
	};

	/** Leave the log view: its query, filter and hold go with it. */
	const closeLogs = (): void => {
		logs.set(false);
		typing.set(false);
		filter.set(false);
		hold.set(undefined);
		clearQuery();
	};

	const select = (id: string | undefined): void => {
		if (id === undefined || id === selectedId()) return;
		if (!view().jobs.some(job => job.id === id)) return;
		held = undefined;
		pin.set(undefined);
		closeLogs();
		selectedId.set(id);
	};

	const move = (delta: number): void => {
		const { jobs } = view();
		const at = jobs.findIndex(job => job.id === selectedId());
		const next = jobs[Math.max(0, Math.min(jobs.length - 1, at + delta))];
		select(next?.id);
	};

	const cancel = (): void => {
		const job = selectedJob();
		if (job?.status === "running" && source.cancel) source.cancel(job.id);
	};

	/** Open the subagent the selected task job runs, closing the sheet so its transcript shows. */
	const focusAgent = (): void => {
		const agentId = selectedJob()?.agentId;
		if (agentId === undefined || !source.focusAgent) return;
		source.focusAgent(agentId);
		source.close();
	};

	/** Pin the output pane to `next`; what the log view held belongs to the source it left. */
	const repin = (next: OutputPin | undefined): void => {
		pin.set(next);
		hold.set(undefined);
	};

	/** Hold the log view on its current output, its first line on screen at `top(view)`. */
	const holdAt = (top: (view: LogView) => number): void => {
		const current = log();
		if (current) hold.set({ text: current.source, top: Math.max(0, top(current)) });
	};

	/** Move to the match `delta` away (wrapping) and scroll it to the middle of the window. */
	const jump = (delta: number): void => {
		const current = log();
		if (!current || current.matches.length === 0) return;
		const count = current.matches.length;
		const next = (((current.current + delta) % count) + count) % count;
		matchAt.set(next);
		hold.set({ text: current.source, top: Math.max(0, current.matches[next]! - JOBS_LOG_LINES / 2) });
	};

	const togglePause = (): void => {
		if (log()?.paused) hold.set(undefined);
		else holdAt(current => current.top);
	};

	const toggleFilter = (): void => {
		filter.set(!filter());
		jump(0);
	};

	const onAction = (act: string, event: { readonly key: string; readonly value?: unknown }): void => {
		// The step view's controls arrive as `shell-viz` actions carrying the control's action.
		if (act === "shell-viz" && typeof event.value === "string") act = event.value;
		if (act === "close") source.close();
		else if (act === "logs") {
			if (logs()) closeLogs();
			else logs.set(true);
		} else if (act === "search") typing.set(log() !== undefined);
		else if (act === "filter") toggleFilter();
		else if (act === "pause") togglePause();
		else if (act === "match:next") jump(1);
		else if (act === "match:prev") jump(-1);
		else if (act === "focus") focusAgent();
		else if (act === "cancel") cancel();
		else if (act === "follow") repin(undefined);
		else if (act.startsWith(SOURCE_ACT)) repin({ source: act.slice(SOURCE_ACT.length) });
		else if (act.startsWith(STEP_ACT)) repin({ step: act.slice(STEP_ACT.length) });
		else preferences.set(changePreferences(preferences(), act));
	};

	const onKey = (key: KeyEvent): boolean => {
		if (logs() && typing()) {
			if (key.kind === "release") return false;
			if (matchesSelectCancel(key)) {
				clearQuery();
				typing.set(false);
			} else if (selectKeyId(key) === "enter") typing.set(false);
			else {
				const next = editLine(query(), key);
				if (next) {
					query.set(next);
					matchAt.set(0);
					jump(0);
				}
			}
			return true;
		}
		if (matchesSelectCancel(key)) {
			if (logs() && query().text !== "") clearQuery();
			else if (logs()) closeLogs();
			else if (open()) open.set(false);
			else source.close();
			return true;
		}
		const id = selectKeyId(key);
		switch (id) {
			case "up":
				if (log()) holdAt(at => at.top - 1);
				else move(-1);
				return true;
			case "down":
				if (log()) holdAt(at => at.top + 1);
				else move(1);
				return true;
			case "enter":
				if (logs() || !selectedJob()) return false;
				open.set(true);
				return true;
			case "x":
				cancel();
				return true;
			case "l":
				if (logs()) closeLogs();
				else logs.set(true);
				return true;
			case "f":
				focusAgent();
				return true;
		}
		if (!log()) return false;
		switch (id) {
			case "/":
				typing.set(true);
				return true;
			case "n":
				jump(1);
				return true;
			case "shift+n":
				jump(-1);
				return true;
			case "m":
				toggleFilter();
				return true;
			case "space":
				togglePause();
				return true;
			case "end":
				hold.set(undefined);
				return true;
			case "pageUp":
				holdAt(at => at.top - (JOBS_LOG_LINES - 1));
				return true;
			case "pageDown":
				holdAt(at => at.top + JOBS_LOG_LINES - 1);
				return true;
			case "home":
				holdAt(() => 0);
				return true;
		}
		return false;
	};

	const term = computed((): JobsSheetTerm => {
		const { now: at } = snapshot();
		const { rows, jobs, running } = view();
		const selected = selectedJob();
		const mode = open() || logs() ? "detail" : "cards";
		let inspected = 0;
		const termRows = rows.map((entry): JobsTermRow => {
			if (entry.kind === "agent")
				return { kind: "agent", place: entry, label: sanitizeDisplaySingleLine(entry.agent.id) };
			const { job } = entry;
			// Cards read each job's widget and output tail; only so many jobs are read per tick.
			const peek = mode === "cards" && inspected++ < CARD_JOBS ? source.inspect(job.id) : undefined;
			const preview = (peek?.output ?? "")
				.split("\n")
				.map(line => sanitizeDisplaySingleLine(line))
				.filter(line => line.trim() !== "")
				.slice(-CARD_PREVIEW_LINES);
			return {
				kind: "job",
				id: job.id,
				place: entry,
				status: job.status,
				type: job.type,
				age: formatDuration(jobAge(job, at)),
				label: job.agentId !== undefined && job.intent ? `${job.agentId}: ${job.intent}` : jobTitle(job),
				card: {
					...(peek?.widget ? { widget: peek.widget } : {}),
					...(job.type === "task" && (job.intent ?? job.caption) ? { stage: job.intent ?? job.caption } : {}),
					preview,
				},
			};
		});
		return {
			role: "omp.jobs.sheet",
			running,
			rows: termRows,
			selected: selected ? jobs.indexOf(selected) : -1,
			mode,
			detail: selected && mode === "detail" ? termDetail(selected, detail(), shown(), log()) : undefined,
		};
	});

	const shown = computed((): ShownOutput | undefined => {
		const job = selectedJob();
		if (!job) return undefined;
		const current = detail();
		// The log view reads back the whole output once it spilled to its file, not just the inline tail.
		const full = logs() && current?.logPath ? source.fullLog?.(current.logPath) : undefined;
		return shownOutput(outputSources(current, job.status === "running", full), pin(), snapshot().now);
	});

	const log = computed((): LogView | undefined => {
		const output = logs() ? shown() : undefined;
		if (!output) return undefined;
		return logView(output.text ?? "", hold(), query(), typing(), filter(), matchAt());
	});

	return (
		<col
			term={term}
			onKey={onKey}
			onAction={onAction}
			onSelect={(item, event) => {
				if (event.key.endsWith(LIST_KEY)) select(item);
			}}
			onActivate={(item, event) => {
				if (event.key.endsWith(LIST_KEY)) select(item);
			}}
		>
			{() =>
				view().rows.length === 0 ? (
					<col key="empty" role="omp.jobs.empty" align="center">
						<icon name="jobs" />
						<text role="omp.jobs.empty.title" text="No background jobs" />
						<text
							role="omp.jobs.empty.note"
							text="Commands and subagent tasks started in the background show up here while they run."
							wrap="word"
						/>
					</col>
				) : (
					<row key="split" role="omp.jobs.split">
						<col key="master" role="omp.jobs.master">
							<list
								key={LIST_KEY}
								selected={() => selectedId()}
								max={{ lines: 12 }}
								actions={{ click: "select", dblclick: "activate" }}
							>
								{() => view().rows.map(entry => <JobListRow entry={entry} now={snapshot().now} />)}
							</list>
						</col>
						{() => {
							const job = selectedJob();
							const output = shown();
							if (!job || !output) return null;
							return (
								<JobDetail
									job={job}
									detail={detail()}
									now={snapshot().now}
									cancellable={source.cancel !== undefined}
									shown={output}
									preferences={preferences()}
									logs={logs()}
									log={log()}
									canFocus={job.agentId !== undefined && source.focusAgent !== undefined}
								/>
							);
						}}
					</row>
				)
			}
			<row key="actions" role="omp.actions" gap="sm" align="center">
				{() =>
					view().rows.length > 0 && (
						<text
							key="summary"
							role="omp.jobs.summary"
							text={`${view().running} running · ${view().recent} recent`}
							wrap="none"
						/>
					)
				}
				<spacer grow={1} />
				<ActionButton id="close" label="Close" title="Close  esc" keys={["escape"]} />
			</row>
		</col>
	);
}

function JobListRow(props: { entry: JobTreeRow<JobsPanelJob>; now: number }): JSXNode {
	const { entry } = props;
	const guide = jobTreeGuide(entry, currentTheme().symbols);
	const label: TspSpan[] = [];
	if (guide) label.push({ t: guide, s: "mono dim" });
	if (entry.kind === "agent") {
		label.push({ t: sanitizeDisplaySingleLine(entry.agent.id) });
		return <text key={`agent-${stableKey(entry.agent.id)}`} role="omp.jobs.group" spans={label} wrap="none" />;
	}
	const { job } = entry;
	const age = formatDuration(jobAge(job, props.now));
	const title = jobTitle(job);
	const state = job.status === "completed" ? "done" : job.status;
	if (job.agentId !== undefined) label.push({ t: `${job.agentId} `, s: "strong" }, { t: title });
	else label.push({ t: title, s: "mono" });
	const tooltip = [
		title,
		job.caption,
		job.intent !== undefined && job.intent !== job.label ? job.label : undefined,
		`${STATUS_LABEL[job.status]} · ${job.type} · ${job.id}`,
	].filter(line => line !== undefined);
	return (
		<item
			key={job.id}
			icon={TYPE_ICON[job.type] ?? "jobs"}
			label={label}
			value={[{ t: age, s: "mono" }]}
			tone={STATUS_TONE[job.status]}
			aria={`${title}, ${state}, ${age}`}
			title={tooltip.join("\n")}
		/>
	);
}

/** Facts of the selected job as a `kv` row. */
function jobFacts(job: JobsPanelJob, detail: JobsPanelDetail | undefined): TspKvProps["items"] {
	const items: TspKvProps["items"][number][] = [];
	if (job.agentId !== undefined) items.push({ k: "Agent", v: [{ t: job.agentId, s: "mono" }] });
	if (detail?.cwd) items.push({ k: "Directory", v: [{ t: detail.cwd, s: "path" }] });
	if (detail && detail.pids.length > 0) items.push({ k: "PIDs", v: [{ t: detail.pids.join(", "), s: "num" }] });
	if (detail?.exitCode !== undefined)
		items.push({
			k: "Exit code",
			v: [{ t: String(detail.exitCode), s: detail.exitCode === 0 ? "success" : "error" }],
		});
	if (detail?.artifactId) items.push({ k: "Full output", v: [{ t: `local://${detail.artifactId}.log`, s: "mono" }] });
	return items;
}

/** A trace snapshot's restored visualization, once read (null: the engine rejected it). */
const kVisualization = Symbol("jobs.visualization");

interface VisualizedTrace extends ShellTrace {
	[kVisualization]?: ShellVisualization | null;
}

/** The command as its shell steps (a traced run); undefined without a trace or when the engine rejects it. */
function stepPresentation(
	trace: ShellTrace | undefined,
	preferences: ShellVizPreferences,
): ShellVizPresentation | undefined {
	if (!trace) return undefined;
	const held = trace as VisualizedTrace;
	let visualization = held[kVisualization];
	if (visualization === undefined) {
		try {
			visualization = new ShellVisualization(JSON.stringify(trace));
		} catch {
			visualization = null;
		}
		held[kVisualization] = visualization;
	}
	return visualization ? readShellPresentation(visualization, preferences, trace) : undefined;
}

const SHELL_LAYERS: readonly ShellVizLayer[] = ["color", "inline", "idioms", "effects", "unwrap"];

/** `preferences` after a step view control (`view:raw`, `layer:color`, `split`); unchanged for anything else. */
function changePreferences(preferences: ShellVizPreferences, act: string): ShellVizPreferences {
	if (act === "view:raw" || act === "view:pseudo") return { ...preferences, view: act.slice(5) as "raw" | "pseudo" };
	if (act === "split") return { ...preferences, split: !preferences.split };
	const layer = SHELL_LAYERS.find(name => act === `layer:${name}`);
	if (layer) return { ...preferences, layers: { ...preferences.layers, [layer]: !preferences.layers[layer] } };
	return preferences;
}

function JobDetail(props: {
	job: JobsPanelJob;
	detail: JobsPanelDetail | undefined;
	now: number;
	cancellable: boolean;
	shown: ShownOutput;
	preferences: ShellVizPreferences;
	/** Log view: the output alone, tall, instead of the job's command, facts and widget. */
	logs: boolean;
	/** The log view's window and controls (set in the log view). */
	log: LogView | undefined;
	/** The job runs a subagent the sheet can open. */
	canFocus: boolean;
}): JSXNode {
	const { job, detail, shown, logs, log } = props;
	const running = job.status === "running";
	const age = Math.round(jobAge(job, props.now));
	const command = detail?.command ?? (job.type === "task" ? undefined : job.label);
	const facts = jobFacts(job, detail);
	const presentation = stepPresentation(detail?.trace, props.preferences);
	return (
		<col key={stableKey(job.id)} role="omp.jobs.detail">
			<row role="omp.jobs.status" gap="sm" align="center">
				<text
					role="omp.jobs.state"
					spans={[STATUS_GLYPH[job.status], { t: ` ${STATUS_LABEL[job.status]}` }]}
					tone={STATUS_TONE[job.status]}
					wrap="none"
				/>
				<elapsed
					role="omp.jobs.age"
					age={age}
					format="short"
					title={running ? "Running for" : "Ran for"}
					stopped={running ? undefined : age}
				/>
				<text role="omp.jobs.id" spans={[{ t: `${job.type} · ${job.id}`, s: "mono" }]} wrap="none" truncate="end" />
				<spacer grow={1} />
				{props.canFocus && (
					<ActionButton
						id="focus"
						label="Open agent"
						title="Open agent  f"
						keys={log?.typing ? undefined : ["f"]}
					/>
				)}
				<ActionButton
					id="logs"
					label={logs ? "Details" : "Logs"}
					title="Toggle full log view  l"
					keys={log?.typing ? undefined : ["l"]}
				/>
				{running && props.cancellable && (
					<ActionButton
						id="cancel"
						label="Cancel job"
						title="Cancel job  x"
						tone="error"
						keys={log?.typing ? undefined : ["x"]}
					/>
				)}
			</row>
			{!logs && job.type === "task" && (
				<col key="about" role="omp.jobs.about" gap="xs">
					<text role="omp.jobs.title" text={jobTitle(job)} title={jobTitle(job)} wrap="word" />
					{job.caption && (
						<text
							role="omp.jobs.caption"
							spans={[{ t: job.caption, s: "muted" }]}
							title={job.caption}
							wrap="word"
						/>
					)}
				</col>
			)}
			{logs ? null : presentation ? (
				<shell
					key="command"
					role="omp.jobs.command"
					presentation={presentation}
					lang="bash"
					preview={{ lines: COMMAND_PREVIEW_LINES }}
					steps
					focus={shown.focus}
				/>
			) : (
				command !== undefined && (
					<code
						role="omp.jobs.command"
						text={command}
						lang="bash"
						wrap
						preview={{ lines: COMMAND_PREVIEW_LINES }}
					/>
				)
			)}
			{!logs && facts.length > 0 && <kv role="omp.jobs.facts" layout="inline" items={facts} />}
			{!logs && detail?.widget && (
				<col key="widget" role="omp.jobs.widget">
					<JobWidget view={detail.widget} />
				</col>
			)}
			<JobOutput shown={shown} running={running} now={props.now} tall={logs} log={log} />
		</col>
	);
}

function JobOutput(props: {
	shown: ShownOutput;
	running: boolean;
	now: number;
	tall: boolean;
	log: LogView | undefined;
}): JSXNode {
	const { shown, running, log } = props;
	const { source } = shown;
	const flowing = source.modified !== undefined && props.now - source.modified < FLOW_WINDOW_MS;
	const menu: TspMenuProps | undefined =
		shown.sources.length > 1
			? {
					text: source.label,
					trigger: "quiet",
					align: "start",
					items: shown.sources.map(entry => ({
						id: `${SOURCE_ACT}${entry.id}`,
						label: entry.label,
						...(entry.detail ? { detail: entry.detail } : {}),
						radio: "source",
						checked: entry.id === source.id,
					})),
				}
			: undefined;
	const note =
		shown.text === undefined
			? "Binary data"
			: shown.text === ""
				? source.open
					? "No output yet"
					: "No output"
				: log && log.text === ""
					? "No lines match"
					: undefined;
	return (
		<col key="out" role="omp.jobs.out" gap="sm">
			<row key="source" role="omp.jobs.source" gap="sm" align="center">
				{menu ? (
					<menu key="sources" title="Output source" {...menu} />
				) : (
					<text role="omp.jobs.label" text={source.label} />
				)}
				{source.detail && (
					<text
						key="stream"
						role="omp.jobs.stream"
						spans={[{ t: source.detail, s: "mono" }]}
						wrap="none"
						truncate="end"
					/>
				)}
				<spacer grow={1} />
				{shown.pinned ? (
					<QuietButton label="Follow live" act="follow" title="Show what the command writes now">
						<row
							key="follow"
							role="omp.btn"
							gap="xs"
							align="center"
							title="Show what the command writes now"
							actions={{ click: "follow" }}
						>
							<text text="Follow live" />
						</row>
					</QuietButton>
				) : (
					running && (
						<text
							key="follow"
							role="omp.jobs.follow"
							text={log?.paused ? "Paused" : "Following"}
							title="Shows what the command writes now; click a step of the command to show its output"
							wrap="none"
							tone={flowing ? "pending" : undefined}
						/>
					)
				)}
			</row>
			{props.tall && log && (
				<row key="logbar" role="omp.jobs.logbar" gap="sm" align="center">
					{log.typing ? (
						<col key="query" grow={1}>
							<input text={log.query.text} cursor={log.query.cursor} prompt="/ " sendable={false} />
						</col>
					) : (
						<ActionButton id="search" label="Search" title="Search the log  /" keys={["/"]} />
					)}
					{log.query.text !== "" && (
						<text key="matches" role="omp.jobs.matches" text={matchLabel(log)} wrap="none" />
					)}
					{log.query.text !== "" && !log.typing && (
						<ActionButton id="match:prev" label="Prev" title="Previous match  N" keys={["N"]} />
					)}
					{log.query.text !== "" && !log.typing && (
						<ActionButton id="match:next" label="Next" title="Next match  n" keys={["n"]} />
					)}
					{!log.typing && (
						<ActionButton
							id="filter"
							label={log.filter ? "Show all" : "Filter"}
							title="Show only the lines with the query  m"
							keys={["m"]}
						/>
					)}
					{!log.typing && (
						<ActionButton
							id="pause"
							label={log.paused ? "Resume" : "Pause"}
							title={log.paused ? "Follow the tail again  space" : "Hold the log where it is  space"}
							keys={["space"]}
						/>
					)}
					<spacer grow={1} />
					{log.paused && (
						<text
							key="paused"
							role="omp.jobs.paused"
							text={log.fresh > 0 ? `Paused · ${freshLabel(log)}` : "Paused"}
							tone="warning"
							wrap="none"
						/>
					)}
				</row>
			)}
			{note !== undefined ? (
				<text key="empty" role="omp.jobs.nooutput" text={note} />
			) : (
				<ansi
					key={`text-${stableKey(source.id)}`}
					role="omp.jobs.output"
					text={log?.text ?? shown.text ?? ""}
					follow={source.open && !log?.paused}
					max={{ h: props.tall ? LOGS_HEIGHT : "16lines" }}
				/>
			)}
		</col>
	);
}

/** The selected job's terminal facts. */
function termDetail(
	job: JobsPanelJob,
	detail: JobsPanelDetail | undefined,
	shown: ShownOutput | undefined,
	log: LogView | undefined,
): JobsTermDetail {
	const facts: string[] = [];
	if (detail?.cwd) facts.push(`cwd ${detail.cwd}`);
	if (detail && detail.pids.length > 0) facts.push(`pid ${detail.pids.join(", ")}`);
	if (detail?.exitCode !== undefined) facts.push(`exit ${detail.exitCode}`);
	if (detail?.artifactId) facts.push(`local://${detail.artifactId}.log`);
	const command = detail?.command ?? (job.type === "task" ? undefined : job.label);
	return {
		caption: job.type === "task" ? job.caption : undefined,
		command,
		facts: facts.join(" · "),
		widget: detail?.widget,
		output: log ? log.text : shown?.text,
		log: log ? { status: logStatus(log) } : undefined,
	};
}
