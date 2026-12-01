/**
 * The jobs sheet in the terminal (`term.role = "omp.jobs.sheet"`): a heading
 * with the running count, the job tree (`>` marks the selected job), then
 * the selected job's caption or command, its facts on one line, its widget
 * and the tail of the output it shows.
 */
import { type Block, defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { jobTreeGuide, type JobTreePlace } from "../../../modes/view-model/overlays/job-tree";
import type { JobWidgetView } from "../../../tools/details/job-widget";
import { jobWidgetRows } from "../tools/jobs/widget";
import { termOf } from "../panels/common";

/** A job or subagent heading in the job tree. */
export type JobsTermRow = {
	readonly place: JobTreePlace;
	readonly label: string;
} & (
	| { readonly kind: "agent" }
	| { readonly kind: "job"; readonly status: string; readonly type: string; readonly age: string }
);

/** The selected job's facts. */
export interface JobsTermDetail {
	/** A task's caption (shown instead of a command). */
	readonly caption?: string;
	readonly command?: string;
	/** `cwd … · pid … · exit … · local://….log`. */
	readonly facts: string;
	readonly widget?: JobWidgetView;
	/** The shown output's text (in the log view: the window of lines on screen). */
	readonly output?: string;
	/** The log view: the output alone, tall, under `status` (query, matches, pause). */
	readonly log?: { readonly status: string };
}

/** The sheet's term facts. */
export type JobsSheetTerm = {
	readonly role: "omp.jobs.sheet";
	readonly running: number;
	readonly rows: readonly JobsTermRow[];
	/** Index of the selected job, not counting headings (-1: none). */
	readonly selected: number;
	readonly detail?: JobsTermDetail;
};

/** Command lines shown before the count of the rest. */
const COMMAND_LINES = 12;
/** Output lines shown from its end. */
const OUTPUT_TAIL_LINES = 8;
/** Output lines the log view shows: the window the panel cuts from the whole output. */
export const JOBS_LOG_LINES = 40;
/** Detail rows are indented under the list. */
const DETAIL_INDENT = "   ";
/** The widget never draws wider. */
const WIDGET_MAX_WIDTH = 80;

/** Status glyph key and color per job status. */
const STATUS_LOOK: Record<string, { symbol: string; color: "accent" | "success" | "error" | "muted" }> = {
	running: { symbol: "status.running", color: "accent" },
	completed: { symbol: "status.success", color: "success" },
	failed: { symbol: "status.error", color: "error" },
	cancelled: { symbol: "status.warning", color: "muted" },
};

defineRolePainter("col", "omp.jobs.sheet", (node, cx): Block => {
	const term = termOf<JobsSheetTerm>(node);
	const width = cx.width;
	const theme = cx.theme;
	const rule = theme.fg("border", theme.symbols.box.horizontal.repeat(Math.max(0, width)));
	const sep = theme.symbols.symbol("sep.dot");
	const hint = (text: string): string => truncate(` ${theme.fg("dim", text)}`, width);
	const header = ` ${theme.style("strong", theme.fg("accent", "Background jobs"))}${theme.fg("muted", `${sep}${term.running ?? 0} running`)}`;
	const rows = [truncate(header, width), rule];
	const entries = term.rows ?? [];
	if (entries.length === 0) {
		rows.push(truncate(` ${theme.fg("muted", "No background jobs")}`, width), rule, hint("esc close"));
		return { rows };
	}
	let jobIndex = 0;
	for (const entry of entries) {
		const guide = theme.fg("dim", jobTreeGuide(entry.place, theme.symbols));
		if (entry.kind === "agent") {
			rows.push(truncate(`  ${guide}${theme.style("strong", entry.label)}`, width));
			continue;
		}
		const selected = jobIndex++ === term.selected;
		const look = STATUS_LOOK[entry.status] ?? STATUS_LOOK.running!;
		const icon = theme.fg(look.color, theme.symbols.symbol(look.symbol));
		const marker = selected ? theme.fg("accent", `${theme.symbols.symbol("nav.cursor")} `) : "  ";
		const label = selected ? theme.style("strong", entry.label) : entry.label;
		const meta = theme.fg("muted", `${entry.type} ${entry.age}`);
		rows.push(truncate(`${marker}${guide}${icon} ${meta}  ${label}`, width));
	}
	const detail = term.detail;
	if (!detail) return { rows };
	rows.push(rule);
	const inner = Math.max(1, width - DETAIL_INDENT.length);
	const indent = (line: string): string => truncate(`${DETAIL_INDENT}${line}`, width);
	if (detail.log) {
		if (detail.log.status) rows.push(indent(theme.fg("accent", detail.log.status)));
	} else {
		if (detail.caption) for (const line of wrap(detail.caption, inner)) rows.push(indent(theme.fg("muted", line)));
		else if (detail.command !== undefined) {
			const lines = replaceTabs(detail.command).split("\n");
			for (const line of lines.slice(0, COMMAND_LINES)) rows.push(indent(line));
			if (lines.length > COMMAND_LINES)
				rows.push(indent(theme.fg("muted", `… ${lines.length - COMMAND_LINES} more command lines`)));
		}
		if (detail.facts) rows.push(indent(theme.fg("dim", detail.facts)));
		if (detail.widget)
			for (const line of jobWidgetRows(theme, detail.widget, Math.min(inner, WIDGET_MAX_WIDTH)))
				rows.push(indent(line));
	}
	const output = (detail.output ?? "").replace(/\n+$/, "");
	const shownLines = detail.log ? JOBS_LOG_LINES : OUTPUT_TAIL_LINES;
	if (output) {
		if (!detail.log) rows.push(indent(theme.fg("border", `${theme.symbols.box.horizontal.repeat(3)} output`)));
		for (const line of output.split("\n").slice(-shownLines)) rows.push(indent(replaceTabs(line)));
	}
	rows.push(rule);
	rows.push(
		hint(
			detail.log
				? "↑↓ scroll · / search · n/N next · m filter · space pause · end follow · l/esc back"
				: "↑↓ select · l logs · f open agent · x cancel · esc close",
		),
	);
	return { rows };
});
