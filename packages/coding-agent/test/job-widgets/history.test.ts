import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type AsyncJob, AsyncJobManager } from "../../src/async/job-manager";
import {
	HISTORY_FILE,
	type JobWidgetAuthorRequest,
	JobWidgetHistory,
	JobWidgets,
	type HistorySample,
	TextTap,
} from "../../src/job-widgets";

let dir: string;
const managers: AsyncJobManager[] = [];

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "job-widget-history-"));
});

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 500 });
	await fs.rm(dir, { recursive: true, force: true });
});

function sample(field: string, t: number, value: number, key = ""): HistorySample {
	return { field, key, t, value };
}

/** Lets the registry's awaited author promise settle and its follow-up run. */
async function settle(): Promise<void> {
	for (let round = 0; round < 5; round++) await Promise.resolve();
}

describe("job widget history", () => {
	it("keeps full-resolution series per job and key, readable by a new store after the first one is gone", async () => {
		const first = new JobWidgetHistory({ dir: () => dir });
		first.record("bg_1", [sample("rps", 1000, 40), sample("p50", 1000, 12, "a"), sample("p50", 1000, 14, "b")]);
		first.record("bg_1", [sample("rps", 2000, 48)]);
		first.record("bg_2", [sample("rps", 2000, 7)]);
		// A series with no number to chart never reaches the file.
		first.record("bg_1", [sample("rps", 3000, Number.NaN)]);
		await first.dispose();

		const second = new JobWidgetHistory({ dir: () => dir });
		const series = await second.readSeries("bg_1");
		expect(series.map(entry => [entry.field, entry.key, entry.points])).toEqual([
			[
				"rps",
				"",
				[
					{ t: 1000, v: 40 },
					{ t: 2000, v: 48 },
				],
			],
			["p50", "a", [{ t: 1000, v: 12 }]],
			["p50", "b", [{ t: 1000, v: 14 }]],
		]);
		expect(await second.readSeries("bg_2")).toHaveLength(1);
		expect(await second.readSeries("bg_3")).toEqual([]);
		await second.dispose();

		const lines = (await fs.readFile(path.join(dir, HISTORY_FILE), "utf8")).trimEnd().split("\n");
		expect(JSON.parse(lines[0])).toEqual({ t: 1000, jobId: "bg_1", field: "rps", value: 40 });
		expect(JSON.parse(lines[1])).toEqual({ t: 1000, jobId: "bg_1", field: "p50", key: "a", value: 12 });
	});

	it("drops the oldest lines once the file passes its bound, keeping whole lines and the newest samples", async () => {
		const maxBytes = 2000;
		const history = new JobWidgetHistory({ dir: () => dir, maxBytes });
		const file = path.join(dir, HISTORY_FILE);
		for (let batch = 0; batch < 20; batch++) {
			history.record(
				"bg_1",
				Array.from({ length: 10 }, (_, index) => sample("loss", batch * 10 + index, batch * 10 + index)),
			);
			await history.flush();
			expect((await fs.stat(file)).size).toBeLessThanOrEqual(maxBytes);
		}
		const lines = (await fs.readFile(file, "utf8")).trimEnd().split("\n");
		const values = lines.map(line => JSON.parse(line).value as number);
		expect(values.at(-1)).toBe(199);
		expect(values[0]).toBeGreaterThan(100);
		expect(values).toEqual(Array.from({ length: values.length }, (_, index) => values[0] + index));
		await history.dispose();

		// A reader after the trim sees only what the file kept.
		const reader = new JobWidgetHistory({ dir: () => dir, maxBytes });
		const [loss] = await reader.readSeries("bg_1");
		expect(loss.points.map(point => point.v)).toEqual(values);
		await reader.dispose();
	});

	it("skips series a rebuilt runtime replays but starts the ones its new spec introduced", async () => {
		const history = new JobWidgetHistory({ dir: () => dir });
		history.record("bg_1", [sample("rps", 1000, 40)]);
		history.record("bg_1", [sample("rps", 5000, 99), sample("p50", 5000, 12)], { replay: true });
		history.record("bg_1", [sample("rps", 6000, 52)]);
		const series = await history.readSeries("bg_1");
		expect(series.find(entry => entry.field === "rps")?.points.map(point => point.v)).toEqual([40, 52]);
		expect(series.find(entry => entry.field === "p50")?.points.map(point => point.v)).toEqual([12]);
		await history.dispose();
	});

	it("leaves out points an earlier process wrote for a job id this one reused", async () => {
		const earlier = new JobWidgetHistory({ dir: () => dir });
		earlier.record("bg_1", [sample("rps", 1000, 1)]);
		await earlier.dispose();
		const later = new JobWidgetHistory({ dir: () => dir });
		later.record("bg_1", [sample("rps", 9000, 2)]);
		await later.flush();
		later.forget("bg_1");
		const [rps] = await later.readSeries("bg_1", 5000);
		expect(rps.points).toEqual([{ t: 9000, v: 2 }]);
		await later.dispose();
	});

	it("serves a session without an artifacts directory from memory", async () => {
		const history = new JobWidgetHistory({ dir: () => null });
		history.record("bg_1", [sample("rps", 1000, 40)]);
		await history.flush();
		expect((await history.readSeries("bg_1"))[0].points).toEqual([{ t: 1000, v: 40 }]);
		history.forget("bg_1");
		expect(await history.readSeries("bg_1")).toEqual([]);
		await history.dispose();
	});
});

const REQ_SPEC = {
	title: "load test",
	rules: [{ from: "out", match: String.raw`^req \d+ rps=(?P<rps>[\d.]+)` }],
	blocks: [{ kind: "spark", field: "rps", label: "req/s" }],
};

describe("job widget registry history", () => {
	it("persists each refresh's numbers and serves them after the registry and its job rows are gone", async () => {
		const manager = new AsyncJobManager({});
		managers.push(manager);
		let offset = 0;
		const calls: PromiseWithResolvers<unknown>[] = [];
		const author = (_request: JobWidgetAuthorRequest): Promise<unknown> => {
			const answer = Promise.withResolvers<unknown>();
			calls.push(answer);
			return answer.promise;
		};
		const history = new JobWidgetHistory({ dir: () => dir });
		const widgets = new JobWidgets({
			author,
			history,
			now: () => Date.now() + offset,
			minIngestMs: 0,
			authorAfterMs: 0,
		});
		const tap = new TextTap("out", "stdout+stderr");
		const done = Promise.withResolvers<string>();
		const id = manager.register("bash", "bench", () => done.promise, {
			widgetInputs: { sources: () => [tap], brief: () => ({ kind: "bash", command: "bench" }) },
		});
		const job = manager.getJob(id) as AsyncJob;

		tap.append("req 1 rps=40\nreq 2 rps=48\nreq 3 rps=52\n");
		widgets.view(job);
		calls[0].resolve(REQ_SPEC);
		await settle();
		for (const rps of [60, 70]) {
			offset += 1000;
			tap.append(`req 9 rps=${rps}\n`);
			widgets.view(job);
		}

		widgets.forget(job.id);
		widgets.dispose();
		await history.dispose();
		done.resolve("ok");

		// The replay at install carried the newest value read so far, the later refreshes one each.
		const reloaded = new JobWidgetHistory({ dir: () => dir });
		const [rps] = await reloaded.readSeries(job.id, job.startTime);
		expect(rps.field).toBe("rps");
		expect(rps.points.map(point => point.v)).toEqual([52, 60, 70]);
		expect(rps.points[0].t).toBeLessThan(rps.points[1].t);
		expect(rps.points[1].t).toBeLessThan(rps.points[2].t);
		await reloaded.dispose();
	});
});
