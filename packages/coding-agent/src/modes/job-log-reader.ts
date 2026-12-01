import { type JobLogChunk, type JobLogRange, MAX_JOB_LOG_BYTES, readLogRange } from "../async/job-log";

const OMITTED_NOTICE = "[earlier output omitted]\n";

/** Where {@link JobLogReader} gets log bytes from; `key` is whatever names a log to the source. */
export interface JobLogSource {
	/** Bytes `range` of the log named `key` (see {@link readLogRange}); rejects when it cannot be read. */
	read(key: string, range: JobLogRange): Promise<JobLogChunk>;
}

/** Logs on this host, keyed by file path. */
export const localJobLogSource: JobLogSource = { read: readLogRange };

interface CachedLog {
	/** Whole lines of the log's newest bytes, without the omitted-output notice. */
	body: string;
	/** Whether older output was dropped from the front of `body`. */
	omitted: boolean;
	/** Offset of the log `body` ends at. */
	size: number;
	/** What {@link JobLogReader.read} answers. */
	text: string;
}

/**
 * Reads the logs background jobs spill their full output to, for the jobs
 * sheet's scrollback. {@link read} answers from memory at once and refreshes
 * in the background whenever the log grew, fetching only the appended bytes
 * from its {@link JobLogSource} and calling `onChange` when new text arrives;
 * only the newest {@link MAX_JOB_LOG_BYTES} of a log are kept.
 */
export class JobLogReader {
	readonly #cache = new Map<string, CachedLog>();
	readonly #inflight = new Set<string>();
	readonly #onChange: () => void;
	readonly #source: JobLogSource;
	#disposed = false;

	constructor(onChange: () => void, source: JobLogSource = localJobLogSource) {
		this.#onChange = onChange;
		this.#source = source;
	}

	/** The last text read from `key`, or undefined before the first read finished (or when the log is gone). */
	read(key: string): string | undefined {
		if (!this.#disposed && !this.#inflight.has(key)) {
			this.#inflight.add(key);
			// Notify after the key is free again, so a listener that reads at once refreshes once more.
			void this.#refresh(key).then(changed => {
				this.#inflight.delete(key);
				if (changed && !this.#disposed) this.#onChange();
			});
		}
		return this.#cache.get(key)?.text;
	}

	dispose(): void {
		this.#disposed = true;
		this.#cache.clear();
	}

	/** Refreshes `key`; resolves whether its text changed. Never rejects. */
	async #refresh(key: string): Promise<boolean> {
		try {
			const cached = this.#cache.get(key);
			const chunk = await this.#source.read(key, { fromByte: cached?.size, maxBytes: MAX_JOB_LOG_BYTES });
			if (this.#disposed) return false;
			let body: string;
			let omitted: boolean;
			if (cached && !chunk.truncatedHead && chunk.size >= cached.size) {
				if (chunk.size === cached.size) return false;
				body = cached.body + chunk.text;
				omitted = cached.omitted;
			} else {
				// First read, or the log shrank or outgrew one chunk: start over from this chunk.
				body = chunk.text;
				omitted = chunk.truncatedHead;
				// The cut may land mid-line (or mid-character): start at the next whole line.
				if (omitted) {
					const newline = body.indexOf("\n");
					body = newline === -1 ? "" : body.slice(newline + 1);
				}
			}
			if (body.length > MAX_JOB_LOG_BYTES) {
				const newline = body.indexOf("\n", body.length - MAX_JOB_LOG_BYTES);
				body = newline === -1 ? "" : body.slice(newline + 1);
				omitted = true;
			}
			this.#cache.set(key, { body, omitted, size: chunk.size, text: omitted ? OMITTED_NOTICE + body : body });
			return true;
		} catch {
			// A log that is gone or unreadable has no scrollback: fall back to the inline tail.
			this.#cache.delete(key);
			return false;
		}
	}
}
