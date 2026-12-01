import * as fs from "node:fs/promises";

/** Most of a job log one read returns, and the jobs sheet keeps: its newest bytes. */
export const MAX_JOB_LOG_BYTES = 2 * 1024 * 1024;

/** Which bytes of a job's log a read asks for. */
export interface JobLogRange {
	/**
	 * Offset to read from, normally the `size` of the previous chunk so reads only fetch what was appended.
	 * Absent, or beyond the end of the log (it shrank), reads from the start.
	 */
	readonly fromByte?: number;
	/** The most bytes to return; a longer range keeps its newest `maxBytes`. */
	readonly maxBytes: number;
}

/** One ranged read of a job log. */
export interface JobLogChunk {
	/** The bytes read, decoded as UTF-8; the cut at the head may land mid-character. */
	readonly text: string;
	/** Offset the text ends at: pass it as the next `fromByte`. Short of the log's end only while a character is half written. */
	readonly size: number;
	/** The text starts after the requested start: the range held more than `maxBytes` and its oldest bytes were dropped. */
	readonly truncatedHead: boolean;
}

/** Bytes at the end of `buffer[0, end)` that begin a UTF-8 character the buffer does not finish. */
function incompleteUtf8Tail(buffer: Buffer, end: number): number {
	for (let index = end - 1; index >= Math.max(0, end - 3); index--) {
		const byte = buffer[index];
		if ((byte & 0xc0) === 0x80) continue;
		const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
		return length > end - index ? end - index : 0;
	}
	return 0;
}

/**
 * Reads `range` of the file at `path`: from `range.fromByte` (or the start) to the end, newest
 * `range.maxBytes` at most. Rejects like `fs.open` when the file is missing or unreadable.
 */
export async function readLogRange(path: string, range: JobLogRange): Promise<JobLogChunk> {
	const handle = await fs.open(path, "r");
	try {
		const { size } = await handle.stat();
		const from = range.fromByte !== undefined && range.fromByte <= size ? range.fromByte : 0;
		const start = Math.max(from, size - range.maxBytes);
		const buffer = Buffer.alloc(size - start);
		const { bytesRead } = buffer.length > 0 ? await handle.read(buffer, 0, buffer.length, start) : { bytesRead: 0 };
		const end = bytesRead - incompleteUtf8Tail(buffer, bytesRead);
		return { text: buffer.toString("utf8", 0, end), size: start + end, truncatedHead: start > from };
	} finally {
		await handle.close();
	}
}
