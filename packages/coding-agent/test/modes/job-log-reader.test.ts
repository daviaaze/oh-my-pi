import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { JobLogReader, MAX_LOG_BYTES } from "../../src/modes/job-log-reader";

let dir: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "job-log-"));
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

/** A reader plus a way to await its next change notification. */
function watched(): { reader: JobLogReader; changed: () => Promise<void> } {
	let wake: (() => void) | undefined;
	const reader = new JobLogReader(() => wake?.());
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

test("keeps only the newest MAX_LOG_BYTES, starting at a whole line, and says earlier output was omitted", async () => {
	const file = path.join(dir, "big.log");
	const line = `${"x".repeat(99)}\n`;
	const total = Math.ceil((MAX_LOG_BYTES * 1.5) / line.length);
	await Bun.write(file, `${line.repeat(total - 1)}last line\n`);
	const { reader, changed } = watched();
	const read = changed();
	reader.read(file);
	await read;
	const text = reader.read(file) ?? "";
	expect(text.startsWith("[earlier output omitted]\n")).toBe(true);
	expect(text.endsWith("last line\n")).toBe(true);
	expect(text.length).toBeLessThanOrEqual(MAX_LOG_BYTES + 64);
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
