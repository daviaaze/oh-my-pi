import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type JobLogRange, MAX_JOB_LOG_BYTES, readLogRange } from "../../src/async/job-log";
import { JobLogReader, type JobLogSource } from "../../src/modes/job-log-reader";

let dir: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "job-log-"));
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

/** A reader plus a way to await its next change notification. */
function watched(source?: JobLogSource): { reader: JobLogReader; changed: () => Promise<void> } {
	let wake: (() => void) | undefined;
	const reader = new JobLogReader(() => wake?.(), source);
	return {
		reader,
		changed: () => {
			const next = Promise.withResolvers<void>();
			wake = next.resolve;
			return next.promise;
		},
	};
}

test("answers undefined first, then the file's text once read, and again when the file grows", async () => {
	const file = path.join(dir, "a.log");
	await Bun.write(file, "one\n");
	const { reader, changed } = watched();
	const first = changed();
	expect(reader.read(file)).toBeUndefined();
	await first;
	expect(reader.read(file)).toBe("one\n");

	await Bun.write(file, "one\ntwo\n");
	const second = changed();
	reader.read(file);
	await second;
	expect(reader.read(file)).toBe("one\ntwo\n");
	reader.dispose();
});

test("keeps only the newest MAX_JOB_LOG_BYTES, starting at a whole line, and says earlier output was omitted", async () => {
	const file = path.join(dir, "big.log");
	const line = `${"x".repeat(99)}\n`;
	const total = Math.ceil((MAX_JOB_LOG_BYTES * 1.5) / line.length);
	await Bun.write(file, `${line.repeat(total - 1)}last line\n`);
	const { reader, changed } = watched();
	const read = changed();
	reader.read(file);
	await read;
	const text = reader.read(file) ?? "";
	expect(text.startsWith("[earlier output omitted]\n")).toBe(true);
	expect(text.endsWith("last line\n")).toBe(true);
	expect(text.length).toBeLessThanOrEqual(MAX_JOB_LOG_BYTES + 64);
	// Every kept line is whole: the cut never leaves a partial one.
	for (const kept of text.split("\n").slice(1, -2)) expect(kept).toBe("x".repeat(99));
	reader.dispose();
});

test("a path that cannot be read answers undefined, and a readable one still works afterwards", async () => {
	const { reader, changed } = watched();
	expect(reader.read(path.join(dir, "missing.log"))).toBeUndefined();
	const file = path.join(dir, "ok.log");
	await Bun.write(file, "fine\n");
	const arrived = changed();
	reader.read(file);
	await arrived;
	expect(reader.read(file)).toBe("fine\n");
	reader.dispose();
});

/** A source over local files that records each range it was asked for. */
function recording(requests: Array<{ key: string; range: JobLogRange }>): JobLogSource {
	return {
		read: (key, range) => {
			requests.push({ key, range });
			return readLogRange(key, range);
		},
	};
}

test("a source is asked only for the bytes appended since the last read, and the text stitches together", async () => {
	const file = path.join(dir, "live.log");
	await Bun.write(file, "one\n");
	const requests: Array<{ key: string; range: JobLogRange }> = [];
	const { reader, changed } = watched(recording(requests));
	const first = changed();
	reader.read(file);
	await first;

	await Bun.write(file, "one\ntwo\n");
	const second = changed();
	reader.read(file);
	await second;
	expect(reader.read(file)).toBe("one\ntwo\n");
	// Reading the text again above refreshed once more; only the first two requests matter here.
	expect(requests.slice(0, 2).map(request => request.range.fromByte)).toEqual([undefined, 4]);
	reader.dispose();
});

test("a log that shrank is read afresh instead of stitched onto the old text", async () => {
	const file = path.join(dir, "rotated.log");
	await Bun.write(file, "old line one\nold line two\n");
	const { reader, changed } = watched();
	const first = changed();
	reader.read(file);
	await first;

	await Bun.write(file, "new\n");
	const second = changed();
	reader.read(file);
	await second;
	expect(reader.read(file)).toBe("new\n");
	reader.dispose();
});

test("a source that falls behind by more than a chunk restarts at a whole line with the omitted notice", async () => {
	const key = "remote-job";
	const chunks: Array<{ text: string; size: number; truncatedHead: boolean }> = [
		{ text: "a\nb\n", size: 4, truncatedHead: false },
		{ text: "tail of c\nd\n", size: 90, truncatedHead: true },
	];
	const source: JobLogSource = { read: async () => chunks.shift() ?? Promise.reject(new Error("exhausted")) };
	const { reader, changed } = watched(source);
	const first = changed();
	reader.read(key);
	await first;
	expect(reader.read(key)).toBe("a\nb\n");

	const second = changed();
	reader.read(key);
	await second;
	expect(reader.read(key)).toBe("[earlier output omitted]\nd\n");
	reader.dispose();
});

test("a source that rejects leaves no scrollback for that key", async () => {
	const source: JobLogSource = { read: () => Promise.reject(new Error("host gone")) };
	const { reader } = watched(source);
	expect(reader.read("job")).toBeUndefined();
	await Promise.resolve();
	expect(reader.read("job")).toBeUndefined();
	reader.dispose();
});
