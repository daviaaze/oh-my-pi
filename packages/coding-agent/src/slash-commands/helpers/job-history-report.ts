import { sanitizeText } from "@oh-my-pi/pi-utils";
import { JOB_HISTORY_MAX_ENTRIES, readJobHistory } from "../../async/job-history";
import { jobDisplayLabel } from "../../async/job-label";
import { formatCoarseDuration } from "../../modes/view-model/chrome/format";
import { truncateToWidth } from "../../utils/text-width";

const DEFAULT_HISTORY_LIMIT = 20;
/** Longest command line a history row shows. */
const COMMAND_WIDTH = 160;

/** Entry count `/jobs history [n]` asks for; undefined when `arg` is not a count of 1 to {@link JOB_HISTORY_MAX_ENTRIES}. */
export function parseJobHistoryLimit(arg: string): number | undefined {
	if (!arg) return DEFAULT_HISTORY_LIMIT;
	if (!/^\d+$/.test(arg)) return undefined;
	const limit = Number(arg);
	return limit >= 1 && limit <= JOB_HISTORY_MAX_ENTRIES ? limit : undefined;
}

/**
 * `/jobs history` rows, newest job first: id, type, status, run time and exit code, then what the job
 * was for, its command, and the log file holding its full output (readable with `read`).
 * Empty when the session recorded no settled job.
 */
export async function jobHistoryRows(artifactsDir: string | null, limit: number): Promise<string[]> {
	if (!artifactsDir) return [];
	const rows: string[] = [];
	for (const entry of await readJobHistory(artifactsDir, limit)) {
		const exit = entry.exitCode === undefined ? "" : `, exit ${entry.exitCode}`;
		const ended = new Date(entry.endTime).toLocaleString("sv-SE");
		const agent = entry.agentId && entry.agentId !== entry.id ? ` ${entry.agentId}` : "";
		rows.push(
			`[${entry.id}] ${entry.type} (${entry.status}) — ${formatCoarseDuration(entry.endTime - entry.startTime)}${exit}, ended ${ended}${agent}`,
		);
		const label = sanitizeText(jobDisplayLabel(entry));
		if (label !== entry.id) rows.push(`  ${label}`);
		const command = entry.command && sanitizeText(entry.command).split("\n")[0];
		if (command && command !== label) rows.push(`  $ ${truncateToWidth(command, COMMAND_WIDTH)}`);
		if (entry.logPath) rows.push(`  log: ${entry.logPath}`);
	}
	return rows;
}
