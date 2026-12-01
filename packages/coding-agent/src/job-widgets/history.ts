/**
 * Full-resolution history of the numbers job widgets read. A runtime keeps
 * only a few hundred points per series for sparks; this store appends one
 * `{t, jobId, field, key?, value}` line per series and refresh to a
 * per-session jsonl under the session's artifacts directory, so a plot can
 * draw a long job from its start, and a job evicted from the registry (or a
 * session reloaded from disk) still has its series.
 *
 * Writes are batched and asynchronous: {@link JobWidgetHistory.record} only
 * queues lines, a timer flushes them with one append, and the file drops its
 * oldest lines down to 75% of `maxBytes` whenever it passes `maxBytes`.
 * A session without an artifacts directory keeps its series in memory only.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";

/** File name under the artifacts directory. */
export const HISTORY_FILE = "job-widget-series.jsonl";
/** Size past which the file drops its oldest lines. */
export const HISTORY_MAX_BYTES = 5 * 1024 * 1024;
/** Share of `maxBytes` a trim keeps, so one trim serves many appends. */
const KEEP_SHARE = 0.75;
/** Delay between a first queued line and its append. */
const FLUSH_MS = 1000;
/** Points one series keeps in memory; trimmed in batches to this once a quarter over. */
const MAX_SERIES_POINTS = 20_000;

/** One value of one series. */
export interface HistoryPoint {
	t: number;
	v: number;
}

/** A field's values over time, or one key's of it (`key` is `""` for a field without keys). */
export interface HistorySeries {
	field: string;
	key: string;
	points: HistoryPoint[];
}

/** A value to append: the newest a series read in one refresh. */
export interface HistorySample {
	field: string;
	key: string;
	t: number;
	value: number;
}

export interface JobWidgetHistoryOptions {
	/** The session's artifacts directory now; `null`/`undefined` while the session keeps none (memory only). */
	dir: () => string | null | undefined;
	/** Size bound of the file; default {@link HISTORY_MAX_BYTES}. */
	maxBytes?: number;
}

function seriesId(field: string, key: string): string {
	return `${field}\u0000${key}`;
}

export class JobWidgetHistory {
	readonly #dir: () => string | null | undefined;
	readonly #maxBytes: number;
	/** Series per job read or recorded by this process. */
	readonly #jobs = new Map<string, Map<string, HistorySeries>>();
	/** Lines queued for the next append. */
	#pending: string[] = [];
	#timer: NodeJS.Timeout | undefined;
	/** Serializes appends, trims and loads: each starts when the previous settled. */
	#chain: Promise<unknown> = Promise.resolve();
	/** File the size below belongs to, and its size; `undefined` before the first append reads it. */
	#file: string | undefined;
	#bytes: number | undefined;
	#disposed = false;

	constructor(options: JobWidgetHistoryOptions) {
		this.#dir = options.dir;
		this.#maxBytes = options.maxBytes ?? HISTORY_MAX_BYTES;
	}

	/**
	 * Queue samples of one job. `replay` marks samples a rebuilt runtime read
	 * again from the job's retained output: series the store already holds
	 * for the job are skipped, so only fields the new spec introduced start
	 * their history there.
	 */
	record(jobId: string, samples: readonly HistorySample[], options: { replay?: boolean } = {}): void {
		if (this.#disposed) return;
		const series = this.#jobs.get(jobId) ?? new Map<string, HistorySeries>();
		let queued = false;
		for (const sample of samples) {
			if (!Number.isFinite(sample.value)) continue;
			const id = seriesId(sample.field, sample.key);
			let known = series.get(id);
			if (known && options.replay) continue;
			if (!known) {
				known = { field: sample.field, key: sample.key, points: [] };
				series.set(id, known);
			}
			known.points.push({ t: sample.t, v: sample.value });
			if (known.points.length > MAX_SERIES_POINTS + MAX_SERIES_POINTS / 4) {
				known.points.splice(0, known.points.length - MAX_SERIES_POINTS);
			}
			this.#pending.push(
				`${JSON.stringify({
					t: sample.t,
					jobId,
					field: sample.field,
					...(sample.key ? { key: sample.key } : {}),
					value: sample.value,
				})}\n`,
			);
			queued = true;
		}
		if (!queued) return;
		this.#jobs.set(jobId, series);
		this.#timer ??= setTimeout(() => void this.flush(), FLUSH_MS).unref();
	}

	/**
	 * Every series of a job at full resolution, oldest point first; empty for a job that never recorded.
	 * `since` (the job's start) leaves out points an earlier process wrote for a job id this one reused.
	 */
	async readSeries(jobId: string, since = Number.NEGATIVE_INFINITY): Promise<HistorySeries[]> {
		let series = this.#jobs.get(jobId);
		if (!series) {
			await this.#enqueue(() => this.#load(jobId));
			series = this.#jobs.get(jobId);
		}
		if (!series) return [];
		return [...series.values()]
			.map(entry => ({ field: entry.field, key: entry.key, points: entry.points.filter(point => point.t >= since) }))
			.filter(entry => entry.points.length > 0);
	}

	/** Drops a job's series from memory, once its row is evicted; the file keeps them for {@link readSeries}. */
	forget(jobId: string): void {
		this.#jobs.delete(jobId);
	}

	/** Appends the queued lines now. */
	flush(): Promise<void> {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
		return this.#enqueue(() => this.#append());
	}

	/** Flushes, then stops accepting samples. */
	async dispose(): Promise<void> {
		await this.flush();
		this.#disposed = true;
		this.#jobs.clear();
	}

	#enqueue(task: () => Promise<void>): Promise<void> {
		const next = this.#chain.then(task);
		// A failed task is logged where it ran; the next one starts regardless.
		this.#chain = next.catch(() => {});
		return next;
	}

	/** The file of the session now, or `undefined` for a session that keeps no artifacts. */
	#path(): string | undefined {
		const dir = this.#dir();
		return dir ? path.join(dir, HISTORY_FILE) : undefined;
	}

	async #append(): Promise<void> {
		const lines = this.#pending;
		this.#pending = [];
		if (lines.length === 0) return;
		const file = this.#path();
		if (!file) return;
		try {
			if (file !== this.#file) {
				this.#file = file;
				this.#bytes = undefined;
				await fs.mkdir(path.dirname(file), { recursive: true });
			}
			this.#bytes ??= await fs.stat(file).then(
				stats => stats.size,
				error => {
					if (isEnoent(error)) return 0;
					throw error;
				},
			);
			const text = lines.join("");
			await fs.appendFile(file, text);
			this.#bytes += Buffer.byteLength(text);
			if (this.#bytes > this.#maxBytes) await this.#trim(file);
		} catch (error) {
			// The next append starts from the file as it is.
			this.#bytes = undefined;
			logger.debug("Job widget history append failed", { file, error: String(error) });
		}
	}

	/** Rewrites the file with its newest whole lines, at most {@link KEEP_SHARE} of the bound. */
	async #trim(file: string): Promise<void> {
		const lines = (await fs.readFile(file, "utf8")).split("\n");
		if (lines.at(-1) === "") lines.pop();
		const budget = Math.floor(this.#maxBytes * KEEP_SHARE);
		let kept = 0;
		let from = lines.length;
		while (from > 0) {
			const size = Buffer.byteLength(lines[from - 1]) + 1;
			if (kept + size > budget) break;
			kept += size;
			from -= 1;
		}
		const temp = `${file}.tmp`;
		await fs.writeFile(temp, from < lines.length ? `${lines.slice(from).join("\n")}\n` : "");
		await fs.rename(temp, file);
		this.#bytes = kept;
	}

	/** Reads one job's series from the file into memory, after the queued lines reached it. */
	async #load(jobId: string): Promise<void> {
		await this.#append();
		const file = this.#path();
		if (!file) return;
		let text: string;
		try {
			text = await fs.readFile(file, "utf8");
		} catch (error) {
			if (!isEnoent(error)) logger.debug("Job widget history read failed", { file, error: String(error) });
			return;
		}
		const needle = `"jobId":${JSON.stringify(jobId)}`;
		const series = new Map<string, HistorySeries>();
		for (const line of text.split("\n")) {
			if (!line.includes(needle)) continue;
			let record: { t?: unknown; jobId?: unknown; field?: unknown; key?: unknown; value?: unknown };
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			if (
				record.jobId !== jobId ||
				typeof record.t !== "number" ||
				typeof record.field !== "string" ||
				typeof record.value !== "number"
			) {
				continue;
			}
			const key = typeof record.key === "string" ? record.key : "";
			const id = seriesId(record.field, key);
			let entry = series.get(id);
			if (!entry) {
				entry = { field: record.field, key, points: [] };
				series.set(id, entry);
			}
			entry.points.push({ t: record.t, v: record.value });
		}
		for (const entry of series.values()) {
			if (entry.points.length > MAX_SERIES_POINTS) entry.points.splice(0, entry.points.length - MAX_SERIES_POINTS);
		}
		// A job this process recorded meanwhile is authoritative.
		if (series.size > 0 && !this.#jobs.has(jobId)) this.#jobs.set(jobId, series);
	}
}
