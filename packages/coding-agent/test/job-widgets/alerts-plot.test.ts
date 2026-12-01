import { afterEach, describe, expect, it } from "bun:test";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { type AsyncJob, AsyncJobManager } from "../../src/async/job-manager";
import {
	buildPlotBlock,
	type HistorySeries,
	type JobWidgetAlertFired,
	type JobWidgetAuthorRequest,
	JobWidgetHistory,
	JobWidgetRuntime,
	JobWidgets,
	PLOT_POINTS,
	TextTap,
	validateJobWidgetSpec,
} from "../../src/job-widgets";
import type { JobWidgetPlotBlock, JobWidgetView } from "../../src/tools/details/job-widget";
import { jobWidgetRows } from "../../src/ui/styles/tools/jobs/widget";

const START = 1_000_000;
const INTENT = "tell me when p99 goes over 500 ms";

const LATENCY_SPEC = {
	title: "load test",
	rules: [
		{
			from: "out",
			match: String.raw`^req \d+ p50=(?P<p50>[\d.]+)ms p99=(?P<p99>[\d.]+)ms`,
		},
	],
	blocks: [{ kind: "spark", field: "p99", label: "p99", unit: "ms" }],
	alerts: [{ field: "p99", op: ">", value: 500, message: "p99 over 500 ms" }],
};

const SAMPLES = [{ id: "out", lines: ["req 1 p50=40ms p99=120ms"] }];

function errorsOf(spec: unknown, brief: string = INTENT): string[] {
	const checked = validateJobWidgetSpec(spec, SAMPLES, brief);
	return checked.ok ? [] : checked.errors;
}

describe("job widget alerts", () => {
	it("accepts alerts on numeric fields whose threshold the job states", () => {
		const checked = validateJobWidgetSpec(LATENCY_SPEC, SAMPLES, INTENT);
		expect(checked.ok).toBe(true);
		expect(checked.ok && checked.spec.alerts).toEqual([
			{ field: "p99", op: ">", value: 500, message: "p99 over 500 ms" },
		]);
	});

	it("rejects malformed alerts", () => {
		const alert = LATENCY_SPEC.alerts[0];
		const withAlerts = (alerts: unknown) => ({ ...LATENCY_SPEC, alerts });
		expect(errorsOf(withAlerts("high"))).toEqual(["alerts: expected an array"]);
		expect(errorsOf(withAlerts([alert, alert, alert, alert, alert]))).toEqual([
			"alerts: expected 0–4 entries, got 5",
		]);
		expect(errorsOf(withAlerts(["p99 > 500"]))).toEqual(["alerts[0]: expected an object"]);
		expect(errorsOf(withAlerts([{ ...alert, op: "~" }]))).toEqual(["alerts[0].op: expected one of > >= < <= == !="]);
		expect(errorsOf(withAlerts([{ ...alert, value: "500" }]))).toEqual(["alerts[0].value: expected a finite number"]);
		expect(errorsOf(withAlerts([{ ...alert, value: undefined }]))).toEqual(["alerts[0].value: required"]);
		expect(errorsOf(withAlerts([{ ...alert, message: " " }]))).toEqual(["alerts[0].message: must not be empty"]);
		expect(errorsOf(withAlerts([{ ...alert, field: "p95" }]))).toEqual([
			'alerts[0]: unknown field "p95"; no rule has a group (?P<p95>…) or count "p95"',
		]);
	});

	it("rejects a threshold the job and its output never state", () => {
		expect(errorsOf({ ...LATENCY_SPEC, alerts: [{ ...LATENCY_SPEC.alerts[0], value: 800 }] })).toEqual([
			"alerts[0].value: 800 appears nowhere in the job or its output; set an alert only when the job's intent states a threshold",
		]);
	});

	it("fires each rule once, at the first value that satisfies it", () => {
		const checked = validateJobWidgetSpec(LATENCY_SPEC);
		if (!checked.ok) throw new Error(checked.errors.join("\n"));
		let now = START;
		const runtime = new JobWidgetRuntime(checked.spec, START, () => now);
		const tap = new TextTap("out", "stdout+stderr");

		tap.append("req 1 p50=40ms p99=120ms\n");
		runtime.ingest([tap], false);
		expect(runtime.takeAlerts()).toEqual([]);

		now += 1000;
		tap.append("req 2 p50=41ms p99=640ms\nreq 3 p50=43ms p99=700ms\n");
		runtime.ingest([tap], false);
		expect(runtime.takeAlerts()).toEqual([{ rule: "p99 > 500", message: "p99 over 500 ms", at: now }]);

		now += 1000;
		tap.append("req 4 p50=44ms p99=900ms\n");
		runtime.ingest([tap], false);
		expect(runtime.takeAlerts()).toEqual([]);
	});
});

const managers: AsyncJobManager[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 500 });
});

/** A registry whose author the test answers by hand, over a bash job reading one tap. */
function registryHarness(options: {
	notify?: (job: AsyncJob, alert: JobWidgetAlertFired) => void;
	history?: JobWidgetHistory;
}) {
	const manager = new AsyncJobManager({});
	managers.push(manager);
	let offset = 0;
	const answers: PromiseWithResolvers<unknown>[] = [];
	const author = (_request: JobWidgetAuthorRequest): Promise<unknown> => {
		const answer = Promise.withResolvers<unknown>();
		answers.push(answer);
		return answer.promise;
	};
	const widgets = new JobWidgets({
		author,
		now: () => Date.now() + offset,
		minIngestMs: 0,
		plotMs: 0,
		...options,
	});
	const tap = new TextTap("out", "stdout+stderr");
	const done = Promise.withResolvers<string>();
	const id = manager.register("bash", "bench", () => done.promise, {
		intent: INTENT,
		widgetInputs: { sources: () => [tap], brief: () => ({ kind: "bash", command: "bench", intent: INTENT }) },
	});
	const job = manager.getJob(id) as AsyncJob;
	/** Resolves with the first view, after a change the registry announces, that `found` accepts. */
	const until = (found: (view: JobWidgetView) => boolean): Promise<JobWidgetView> => {
		const match = Promise.withResolvers<JobWidgetView>();
		const stop = widgets.subscribe(() => {
			const view = widgets.view(job);
			if (view && found(view)) match.resolve(view);
		});
		return match.promise.finally(stop);
	};
	return {
		widgets,
		job,
		tap,
		answers,
		until,
		advance(ms: number) {
			offset += ms;
		},
		finish: () => done.resolve("ok"),
	};
}

describe("job widget registry alerts", () => {
	it("notifies the job's owner once per rule and records the alert on the view", async () => {
		const notices: [string, JobWidgetAlertFired][] = [];
		const h = registryHarness({ notify: (job, alert) => notices.push([job.id, alert]) });
		h.tap.append("req 1 p50=40ms p99=120ms\nreq 2 p50=41ms p99=640ms\nreq 3 p50=43ms p99=700ms\n");
		h.advance(15_000);
		const live = h.until(view => view.state === "live");
		h.widgets.view(h.job);
		h.answers[0].resolve(LATENCY_SPEC);
		const view = await live;

		expect(notices).toHaveLength(1);
		expect(notices[0][0]).toBe(h.job.id);
		expect(notices[0][1]).toMatchObject({ rule: "p99 > 500", message: "p99 over 500 ms" });
		expect(view.alerts).toEqual([{ message: "p99 over 500 ms", at: notices[0][1].at }]);

		h.advance(1000);
		h.tap.append("req 4 p50=44ms p99=950ms\n");
		expect(h.widgets.view(h.job)?.alerts).toHaveLength(1);
		expect(notices).toHaveLength(1);
		h.widgets.dispose();
		h.finish();
	});

	it("does not fire an alert whose condition never holds", async () => {
		const notices: JobWidgetAlertFired[] = [];
		const h = registryHarness({ notify: (_job, alert) => notices.push(alert) });
		h.tap.append("req 1 p50=40ms p99=120ms\nreq 2 p50=41ms p99=140ms\nreq 3 p50=43ms p99=130ms\n");
		h.advance(15_000);
		const live = h.until(view => view.state === "live");
		h.widgets.view(h.job);
		h.answers[0].resolve(LATENCY_SPEC);
		const view = await live;
		expect(notices).toEqual([]);
		expect(view.alerts).toBeUndefined();
		h.widgets.dispose();
		h.finish();
	});
});

const history: HistorySeries[] = [
	{
		field: "p50",
		key: "",
		points: [
			{ t: 1000, v: 10 },
			{ t: 2000, v: 20 },
			{ t: 3000, v: 30 },
		],
	},
	{
		field: "p99",
		key: "a",
		points: [
			{ t: 1500, v: 100 },
			{ t: 2500, v: 300 },
		],
	},
	{ field: "p99", key: "b", points: [{ t: 2000, v: 200 }] },
];

const clock = (t: number) => new Date(t).toTimeString().slice(0, 8);

describe("job widget plot", () => {
	it("validates a plot's series like any other reference", () => {
		const plot = {
			kind: "plot" as const,
			label: "latency",
			series: [{ field: "p50", label: "median" }, { field: "p99" }],
			unit: "ms",
		};
		const checked = validateJobWidgetSpec({ ...LATENCY_SPEC, blocks: [plot] });
		expect(checked.ok && checked.spec.blocks).toEqual([plot]);
		expect(errorsOf({ ...LATENCY_SPEC, blocks: [{ ...plot, series: [] }] })).toEqual([
			"blocks[0].series: expected 1–4 entries, got 0",
		]);
		expect(errorsOf({ ...LATENCY_SPEC, blocks: [{ ...plot, series: [{ field: "p95" }] }] })).toEqual([
			'blocks[0] (plot).series[0]: unknown field "p95"; no rule has a group (?P<p95>…) or count "p95"',
		]);
	});

	it("overlays the named series over one shared domain, merging a field's keys by time, with a tip per point", () => {
		const block = buildPlotBlock(
			{ kind: "plot", label: "latency", unit: "ms", series: [{ field: "p50", label: "median" }, { field: "p99" }] },
			history,
		);
		expect(block).toEqual({
			kind: "plot",
			label: "latency",
			series: [
				{
					label: "median",
					times: [1000, 2000, 3000],
					values: [10, 20, 30],
					tips: [`${clock(1000)} · 10 ms`, `${clock(2000)} · 20 ms`, `${clock(3000)} · 30 ms`],
					last: "30 ms",
				},
				{
					label: "p99",
					times: [1500, 2000, 2500],
					values: [100, 200, 300],
					tips: [`${clock(1500)} · 100 ms`, `${clock(2000)} · 200 ms`, `${clock(2500)} · 300 ms`],
					last: "300 ms",
				},
			],
			// The data's 10–300 range padded by 10% of its span, the bottom held at 0.
			min: 0,
			max: 329,
			from: 1000,
			to: 3000,
		});
	});

	it("draws one key of a field alone, and leaves out a series without points", () => {
		const block = buildPlotBlock(
			{ kind: "plot", label: "p99 b", series: [{ field: "p99", key: "b" }, { field: "loss" }], min: 0, max: 1000 },
			history,
		);
		expect(block.series.map(line => [line.label, line.values])).toEqual([["b", [200]]]);
		expect([block.min, block.max]).toEqual([0, 1000]);
	});

	it("downsamples a long series to its point budget but reports the real latest value", () => {
		const points = Array.from({ length: 600 }, (_, index) => ({ t: index * 1000, v: index }));
		const block = buildPlotBlock({ kind: "plot", label: "loss", series: [{ field: "loss" }] }, [
			{ field: "loss", key: "", points },
		]);
		const [line] = block.series;
		expect(line.values).toHaveLength(PLOT_POINTS);
		expect(line.times.at(-1)).toBe(599_000);
		expect(line.values[0]).toBe(2);
		expect(line.last).toBe("599");
	});

	it("reads the plot back from the history into the registry's view as numbers arrive", async () => {
		const spec = {
			...LATENCY_SPEC,
			alerts: undefined,
			blocks: [
				{
					kind: "plot",
					label: "latency",
					series: [{ field: "p50", label: "median" }, { field: "p99" }],
					unit: "ms",
				},
			],
		};
		const h = registryHarness({ history: new JobWidgetHistory({ dir: () => null }) });
		h.tap.append("req 1 p50=40ms p99=120ms\nreq 2 p50=41ms p99=130ms\nreq 3 p50=43ms p99=140ms\n");
		h.advance(15_000);
		const plotOf = (view: JobWidgetView) =>
			view.blocks.find((block): block is JobWidgetPlotBlock => block.kind === "plot");
		const first = h.until(view => plotOf(view) !== undefined);
		h.widgets.view(h.job);
		h.answers[0].resolve(spec);
		const installed = plotOf(await first);
		expect(installed?.series.map(line => [line.label, line.values])).toEqual([
			["median", [43]],
			["p99", [140]],
		]);

		h.advance(1000);
		const second = h.until(view => plotOf(view)?.series[0].values.length === 2);
		h.tap.append("req 4 p50=45ms p99=150ms\n");
		h.widgets.view(h.job);
		const grown = plotOf(await second);
		expect(grown?.series.map(line => [line.values, line.last])).toEqual([
			[[43, 45], "45 ms"],
			[[140, 150], "150 ms"],
		]);
		h.widgets.dispose();
		h.finish();
	});

	it("draws in the terminal as braille cells over a legend, under the alerts", () => {
		const plot = buildPlotBlock(
			{ kind: "plot", label: "latency", unit: "ms", series: [{ field: "p50", label: "median" }, { field: "p99" }] },
			history,
		);
		const view: JobWidgetView = {
			title: "load test",
			blocks: [plot],
			state: "live",
			updatedAt: 0,
			alerts: [{ message: "p99 over 500 ms", at: 1 }],
		};
		const theme = loadThemeSync("dark", { symbolPreset: "ascii" });
		const rows = jobWidgetRows(theme, view, 60).map(row => Bun.stripANSI(row));
		const braille = (row: string): number => [...row].findIndex(char => char >= "\u2801" && char <= "\u28ff");

		expect(rows[1]).toContain("p99 over 500 ms");
		expect(rows[2].trim()).toBe("latency");
		const [top, middle, bottom] = rows.slice(3, 6);
		expect(top.endsWith("329")).toBe(true);
		expect(middle.trimEnd().length).toBeGreaterThan(0);
		expect(bottom.endsWith("0")).toBe(true);
		// The slow median sits at the bottom from the left; the p99 climbs to the top at the right.
		expect(braille(bottom)).toBeGreaterThanOrEqual(0);
		expect(braille(top)).toBeGreaterThan(braille(bottom));
		expect(rows[6]).toContain("median 30 ms");
		expect(rows[6]).toContain("p99 300 ms");
	});
});
