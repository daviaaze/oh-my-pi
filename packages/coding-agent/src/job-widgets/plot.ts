/**
 * A plot block from a job's persisted series: the lines its spec names,
 * downsampled to {@link PLOT_POINTS} each over one shared value and time
 * domain, with a tooltip per point.
 */
import type { JobWidgetPlotBlock, JobWidgetPlotSeries } from "../tools/details/job-widget";
import { formatWidgetNumber } from "./format";
import type { HistoryPoint, HistorySeries } from "./history";
import { downsample, sparkDomain } from "./runtime";
import type { JobWidgetPlotSpec } from "./spec";

/** Points a plot line keeps after downsampling. */
export const PLOT_POINTS = 120;

/** The points a spec line reads: its key's series, or every key of the field merged by time when no key is named. */
function linePoints(history: readonly HistorySeries[], field: string, key: string | undefined): HistoryPoint[] {
	const own = history.filter(series => series.field === field && (key === undefined || series.key === key));
	if (own.length <= 1) return own[0]?.points ?? [];
	return own.flatMap(series => series.points).sort((a, b) => a.t - b.t);
}

export function buildPlotBlock(spec: JobWidgetPlotSpec, history: readonly HistorySeries[]): JobWidgetPlotBlock {
	const series: JobWidgetPlotSeries[] = [];
	for (const line of spec.series) {
		const raw = linePoints(history, line.field, line.key);
		const points = downsample(raw, PLOT_POINTS);
		if (points.length === 0) continue;
		series.push({
			label: line.label ?? (line.key || line.field),
			times: points.map(point => point.t),
			values: points.map(point => point.v),
			tips: points.map(
				point => `${new Date(point.t).toTimeString().slice(0, 8)} · ${formatWidgetNumber(point.v, spec.unit)}`,
			),
			// The newest value itself, not the mean of the bucket the line's end was downsampled into.
			last: formatWidgetNumber(raw[raw.length - 1].v, spec.unit),
		});
	}
	const values = series.flatMap(line => line.values);
	const times = series.flatMap(line => line.times);
	const { min, max } = sparkDomain(values, spec.min, spec.max);
	return {
		kind: "plot",
		label: spec.label,
		series,
		min,
		max,
		from: times.length > 0 ? Math.min(...times) : 0,
		to: times.length > 0 ? Math.max(...times) : 0,
	};
}
