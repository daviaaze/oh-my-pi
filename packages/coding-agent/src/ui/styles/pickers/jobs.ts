/**
 * The jobs sheet in the terminal (`term.role = "omp.jobs.sheet"`), in two
 * modes. `cards`: one compact card per job, drawn as the wait card draws it
 * (status, `⟦type⟧`, name, live widget, last output lines) with the selected
 * one marked. `detail`: the selected job alone, its whole card, command,
 * facts and output tail, or, in the log view, the output window under the
 * query status.
 */
import { type Block, defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { jobTreeGuide, type JobTreePlace } from "../../../modes/view-model/overlays/job-tree";
import type { JobWidgetView } from "../../../tools/details/job-widget";
import type { JobTile } from "../../tools/jobs/widget";
import { termOf } from "../panels/common";
import { bracketed } from "../tools/frame";
import { jobTileRows, jobWidgetRows } from "../tools/jobs/widget";

/** What a job's card shows beyond its row. */
export interface JobsTermCard {
	readonly widget?: JobWidgetView;
	/** What the job is doing or for, under its name. */
	readonly stage?: string;
	/** The last lines of the job's output, shown when no live widget draws it. */
	readonly preview: readonly string[];
}

/** A job or subagent heading in the job tree. */
export type JobsTermRow = {
	readonly place: JobTreePlace;
	readonly label: string;
} & (
	| { readonly kind: "agent" }
	| {
			readonly kind: "job";
			readonly id: string;
			readonly status: string;
			readonly type: string;
			readonly age: string;
			readonly card?: JobsTermCard;
	  }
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
	/** `cards`: every job; `detail`: the selected one alone. */
	readonly mode: "cards" | "detail";
	readonly detail?: JobsTermDetail;
};

/** Command lines shown before the count of the rest. */
const COMMAND_LINES = 12;
/** Output lines a job's detail shows from its end. */
const OUTPUT_TAIL_LINES = 16;
/** Output lines the log view shows: the window the panel cuts from the whole output. */
export const JOBS_LOG_LINES = 40;
/** Detail rows are indented under the header. */
const DETAIL_INDENT = "   ";
/** Rows the sheet keeps for itself when cards scroll: header, rules, hint. */
const CHROME_ROWS = 5;
/** Cards fill this many rows when the host fixes no height. */
const DEFAULT_ROWS = 32;

/** Status glyph key and color per job status. */
const STATUS_LOOK: Record<string, { symbol: string; color: "accent" | "success" | "error" | "muted" }> = {
	running: { symbol: "status.running", color: "accent" },
	completed: { symbol: "status.success", color: "success" },
	failed: { symbol: "status.error", color: "error" },
	cancelled: { symbol: "status.warning", color: "muted" },
};

const HINTS = {
	cards: "↑↓ select · enter open · l logs · f open agent · x cancel · esc close",
	detail: "↑↓ switch job · l logs · f open agent · x cancel · esc back",
	log: "↑↓ scroll · / search · n/N next · m filter · space pause · end follow · l/esc back",
};

defineRolePainter("col", "omp.jobs.sheet", (node, cx): Block => {
	const term = termOf<JobsSheetTerm>(node);
	const width = cx.width;
	const theme = cx.theme;
	const rule = theme.fg("border", theme.symbols.box.horizontal.repeat(Math.max(0, width)));
	const sep = theme.symbols.symbol("sep.dot");
	const hint = (text: string): string => truncate(` ${theme.fg("dim", text)}`, width);
	const title = theme.style("strong", theme.fg("accent", "Background jobs"));
	const entries = term.rows ?? [];
	if (entries.length === 0) {
		return {
			rows: [
				truncate(` ${title}`, width),
				rule,
				truncate(` ${theme.fg("muted", "No background jobs")}`, width),
				rule,
				hint("esc close"),
			],
		};
	}

	/** A job's status glyph, `⟦type⟧` and tree branch: what leads its card's head row. */
	const lead = (entry: JobsTermRow & { kind: "job" }): string => {
		const look = STATUS_LOOK[entry.status] ?? STATUS_LOOK.running!;
		const guide = theme.fg("dim", jobTreeGuide(entry.place, theme.symbols));
		const icon = theme.fg(look.color, theme.symbols.symbol(look.symbol));
		return `${guide}${icon} ${theme.fg(look.color, bracketed(theme, entry.type))} `;
	};
	const tileOf = (entry: JobsTermRow & { kind: "job" }, widget: JobWidgetView | undefined): JobTile => ({
		id: entry.id,
		type: entry.type as JobTile["type"],
		status: entry.status as JobTile["status"],
		label: entry.label,
		live: entry.status === "running",
		...(widget ? { widget } : {}),
		...(entry.card?.stage ? { stage: entry.card.stage } : {}),
	});

	if (term.mode === "detail") {
		const entry = entries.filter((row): row is JobsTermRow & { kind: "job" } => row.kind === "job")[
			term.selected ?? -1
		];
		const detail = term.detail;
		if (!entry || !detail) return { rows: [truncate(` ${title}`, width), rule, hint(HINTS.detail)] };
		const rows = [truncate(` ${title}${theme.fg("muted", ` › ${entry.id}`)}`, width), rule];
		const inner = Math.max(1, width - DETAIL_INDENT.length);
		const indent = (line: string): string => truncate(`${DETAIL_INDENT}${line}`, width);
		const log = detail.log;
		if (!log) {
			const card = jobTileRows(theme, tileOf(entry, detail.widget), Math.max(1, width - 2), {
				lead: lead(entry),
				meta: theme.fg("dim", entry.age),
				full: true,
			});
			card.forEach((row, index) =>
				rows.push(
					truncate(
						`${index === 0 ? theme.fg("accent", `${theme.symbols.symbol("nav.cursor")} `) : "  "}${row}`,
						width,
					),
				),
			);
			if (detail.widget && detail.widget.state !== "live")
				for (const line of jobWidgetRows(theme, detail.widget, Math.min(inner, 80))) rows.push(indent(line));
			rows.push(rule);
			if (detail.caption) for (const line of wrap(detail.caption, inner)) rows.push(indent(theme.fg("muted", line)));
			else if (detail.command !== undefined) {
				const lines = replaceTabs(detail.command).split("\n");
				for (const line of lines.slice(0, COMMAND_LINES)) rows.push(indent(line));
				if (lines.length > COMMAND_LINES)
					rows.push(indent(theme.fg("muted", `… ${lines.length - COMMAND_LINES} more command lines`)));
			}
			if (detail.facts) rows.push(indent(theme.fg("dim", detail.facts)));
		} else if (log.status) rows.push(indent(theme.fg("accent", log.status)));
		const output = (detail.output ?? "").replace(/\n+$/, "");
		if (output) {
			if (!log) rows.push(indent(theme.fg("border", `${theme.symbols.box.horizontal.repeat(3)} output`)));
			for (const line of output.split("\n").slice(-(log ? JOBS_LOG_LINES : OUTPUT_TAIL_LINES)))
				rows.push(indent(replaceTabs(line)));
		}
		rows.push(rule, hint(log ? HINTS.log : HINTS.detail));
		return { rows };
	}

	// Cards: one block per job (its subagent heading first), the window of blocks holding the selected one.
	const blocks: string[][] = [];
	let selectedBlock = 0;
	let heading: string[] = [];
	let jobIndex = 0;
	for (const entry of entries) {
		if (entry.kind === "agent") {
			heading.push(
				truncate(
					`  ${theme.fg("dim", jobTreeGuide(entry.place, theme.symbols))}${theme.style("strong", entry.label)}`,
					width,
				),
			);
			continue;
		}
		const selected = jobIndex++ === term.selected;
		const card = entry.card;
		const rows = jobTileRows(theme, tileOf(entry, card?.widget), Math.max(1, width - 2), {
			lead: lead(entry),
			meta: theme.fg("dim", entry.age),
			full: false,
		}).map(
			(row, index) =>
				`${index === 0 && selected ? theme.fg("accent", `${theme.symbols.symbol("nav.cursor")} `) : "  "}${row}`,
		);
		if (card?.widget?.state !== "live")
			for (const line of card?.preview ?? [])
				rows.push(truncate(`    ${theme.fg("dim", replaceTabs(line))}`, width));
		if (selected) selectedBlock = blocks.length;
		blocks.push([...heading, ...rows.map(row => truncate(row, width))]);
		heading = [];
	}
	// Each block is followed by a blank row; the window starts as late as keeps the selected block within the budget.
	const budget = Math.max(1, (cx.height ?? DEFAULT_ROWS) - CHROME_ROWS);
	let first = 0;
	const span = (from: number, to: number): number =>
		blocks.slice(from, to + 1).reduce((sum, block) => sum + block.length + 1, 0);
	while (first < selectedBlock && span(first, selectedBlock) > budget) first++;
	let last = selectedBlock;
	while (last + 1 < blocks.length && span(first, last + 1) <= budget) last++;
	const clipped = first > 0 || last + 1 < blocks.length;
	const header = ` ${title}${theme.fg("muted", `${sep}${term.running ?? 0} running`)}${
		clipped ? theme.fg("muted", `${sep}${first + 1}–${last + 1} of ${blocks.length}`) : ""
	}`;
	const rows = [truncate(header, width), rule];
	for (const block of blocks.slice(first, last + 1)) rows.push(...block, "");
	rows.push(rule, hint(HINTS.cards));
	return { rows };
});
