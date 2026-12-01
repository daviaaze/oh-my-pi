import * as fs from "node:fs/promises";

/** Most of a log the jobs sheet holds: its newest bytes. */
export const MAX_LOG_BYTES = 2 * 1024 * 1024;
const OMITTED_NOTICE = "[earlier output omitted]\n";

interface CachedLog {
	text: string;
	size: number;
	mtimeMs: number;
}

/**
 * Reads the files background jobs spill their full output to, for the jobs
 * sheet's scrollback. {@link read} answers from memory at once and refreshes
 * in the background whenever the file changed, calling `onChange` when new
 * text arrives; only the newest {@link MAX_LOG_BYTES} of a file are kept.
 */
export class JobLogReader {
	readonly #cache = new Map<string, CachedLog>();
	readonly #inflight = new Set<string>();
	readonly #onChange: () => void;
	#disposed = false;

	constructor(onChange: () => void) {
		this.#onChange = onChange;
	}

	/** The last text read from `path`, or undefined before the first read finished (or when the file is gone). */
	read(path: string): string | undefined {
		if (!this.#disposed && !this.#inflight.has(path)) {
			this.#inflight.add(path);
			void this.#refresh(path).finally(() => this.#inflight.delete(path));
		}
		return this.#cache.get(path)?.text;
	}

	dispose(): void {
		this.#disposed = true;
		this.#cache.clear();
	}

	async #refresh(path: string): Promise<void> {
		try {
			const stat = await fs.stat(path);
			const cached = this.#cache.get(path);
			if (cached?.size === stat.size && cached.mtimeMs === stat.mtimeMs) return;
			const start = Math.max(0, stat.size - MAX_LOG_BYTES);
			const handle = await fs.open(path, "r");
			let text: string;
			try {
				const buffer = Buffer.alloc(stat.size - start);
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
				text = buffer.toString("utf8", 0, bytesRead);
			} finally {
				await handle.close();
			}
			if (start > 0) {
				// The cut may land mid-line (or mid-character): start at the next whole line.
				const newline = text.indexOf("\n");
				text = OMITTED_NOTICE + (newline === -1 ? "" : text.slice(newline + 1));
			}
			if (this.#disposed) return;
			this.#cache.set(path, { text, size: stat.size, mtimeMs: stat.mtimeMs });
			this.#onChange();
		} catch {
			// A file that is gone or unreadable has no scrollback: fall back to the inline tail.
			this.#cache.delete(path);
		}
	}
}
