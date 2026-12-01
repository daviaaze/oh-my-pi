/**
 * Per-session record of settled async jobs. Job rows leave the manager a few minutes after
 * they settle; the history keeps what a reader still wants of them — what ran, how it ended
 * and where its full output lives — as one JSON line per job in the session artifacts directory
 * (`<artifacts>/jobs-history.jsonl`), newest last, bounded to {@link JOB_HISTORY_MAX_ENTRIES}.
 *
 * {@link AsyncJobManager} appends an entry when a job settles; {@link readJobHistory} reads them back.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { AsyncJob } from "./job-manager";

/** History file name inside the artifacts directory. */
const JOB_HISTORY_FILE = "jobs-history.jsonl";
/** Entries kept; appending past it drops the oldest. */
export const JOB_HISTORY_MAX_ENTRIES = 500;

/** What the history keeps of one settled job. */
export interface JobHistoryEntry {
	id: string;
	type: AsyncJob["type"];
	label: string;
	intent?: string;
	/** Full command line of a job that ran a process. */
	command?: string;
	cwd?: string;
	status: Exclude<AsyncJob["status"], "running">;
	exitCode?: number;
	startTime: number;
	endTime: number;
	ownerId?: string;
	agentId?: string;
	/** File holding the job's full output once it outgrew the inline tail; readable with `read`. */
	logPath?: string;
}

/** Appends and line counts per artifacts directory; one chain serialises its writers and readers. */
const queues = new Map<string, Promise<void>>();
const counts = new Map<string, number>();

/**
 * Exit status of a settled job: what its body reported, else 0 for a bash job that completed
 * (bash reports only non-zero exits); undefined when none is known.
 */
export function asyncJobExitCode(job: AsyncJob): number | undefined {
	const reported = job.latestDetails?.exitCode;
	if (typeof reported === "number") return reported;
	return job.type === "bash" && job.status === "completed" ? 0 : undefined;
}

/** Append a settled job to the history under `artifactsDir`. Failures are logged, never thrown. */
export function appendJobHistory(artifactsDir: string, job: AsyncJob): void {
	if (job.status === "running") return;
	const entry: JobHistoryEntry = {
		id: job.id,
		type: job.type,
		label: job.label,
		intent: job.intent,
		command: job.process?.command,
		cwd: job.process?.cwd,
		status: job.status,
		exitCode: asyncJobExitCode(job),
		startTime: job.startTime,
		endTime: job.endTime ?? Date.now(),
		ownerId: job.ownerId,
		agentId: job.agentId,
		logPath: job.process?.logPath?.(),
	};
	const line = `${JSON.stringify(entry)}\n`;
	const queued = (queues.get(artifactsDir) ?? Promise.resolve())
		.then(() => appendLine(artifactsDir, line))
		.catch(error => {
			logger.warn("Job history append failed", { dir: artifactsDir, error: String(error) });
		});
	queues.set(artifactsDir, queued);
}

async function appendLine(dir: string, line: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	const file = path.join(dir, JOB_HISTORY_FILE);
	const count = counts.get(dir) ?? (await readLines(file)).length;
	if (count < JOB_HISTORY_MAX_ENTRIES) {
		await fs.appendFile(file, line);
		counts.set(dir, count + 1);
		return;
	}
	const kept = [...(await readLines(file)), line.trimEnd()].slice(-JOB_HISTORY_MAX_ENTRIES);
	const staging = `${file}.tmp`;
	await Bun.write(staging, `${kept.join("\n")}\n`);
	await fs.rename(staging, file);
	counts.set(dir, kept.length);
}

/** Non-empty lines of `file`; none when it does not exist. */
async function readLines(file: string): Promise<string[]> {
	try {
		return (await Bun.file(file).text()).split("\n").filter(line => line.length > 0);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/**
 * The newest `limit` settled jobs of the session whose artifacts live in `artifactsDir`, newest
 * first. Waits for appends already queued in this process; lines a crash left torn are skipped.
 */
export async function readJobHistory(artifactsDir: string, limit: number): Promise<JobHistoryEntry[]> {
	await queues.get(artifactsDir);
	const entries: JobHistoryEntry[] = [];
	const lines = await readLines(path.join(artifactsDir, JOB_HISTORY_FILE));
	for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
		try {
			const entry = JSON.parse(lines[i]) as JobHistoryEntry;
			if (typeof entry.id === "string") entries.push(entry);
		} catch {
			// A torn line from a crash mid-append; the entries around it stay valid.
		}
	}
	return entries;
}
