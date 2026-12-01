/**
 * The widgets of one root session's jobs: derives each shown job's view from
 * its live output, asks the cheap model for a spec once the job has output
 * worth describing (and for a caption of a command that needs explaining),
 * and pushes refreshed views to subscribers while jobs run.
 */
import type { JobWidgetAlert, JobWidgetPlotBlock, JobWidgetView } from "../tools/details/job-widget";
import { logger } from "@oh-my-pi/pi-utils";
import type { AsyncJob } from "../async/job-manager";
import type { JobWidgetAuthor, JobWidgetAuthorRequest } from "./author";
import { type JobCaptionWriter, needsJobCaption, normalizeJobCaption } from "./caption";
import type { HistorySeries, JobWidgetHistory } from "./history";
import { buildPlotBlock } from "./plot";
import { type JobWidgetAlertFired, JobWidgetRuntime, sampleLines } from "./runtime";
import { jobDisplayLabel } from "../async/job-label";
import { type JobWidgetSpec, jobWidgetSkip, validateJobWidgetSpec } from "./spec";
import type { JobWidgetBrief, JobWidgetRegistry } from "./types";

/** Tunables; the defaults are the product behavior, tests shrink the clocks. */
export interface JobWidgetsOptions {
	/** Writes specs; absent = fallback views only. */
	author?: JobWidgetAuthor;
	/** Writes command captions; absent = no captions. */
	captioner?: JobCaptionWriter;
	/** Whether widgets and captions are on (`async.widgets`); read on every call. */
	enabled?: () => boolean;
	now?: () => number;
	/** Background refresh period while subscribers watch running widgets. */
	refreshMs?: number;
	/** Minimum time between two reads of one job's sources. */
	minIngestMs?: number;
	/** Job age before a spec or a caption may be requested. */
	authorAfterMs?: number;
	/** Spec and caption requests in flight at once, across jobs. */
	maxInFlight?: number;
	/** Spec requests (each with its one retry) per job. */
	maxAttempts?: number;
	/** Unmatched lines on the rules' sources that suggest the spec stopped fitting. */
	driftLines?: number;
	/** Age of the newest matched data past which drift re-authors. */
	driftStaleMs?: number;
	/** Minimum time between two reads of a job's history to redraw its plot blocks. */
	plotMs?: number;
	/** Where each refresh appends the numbers it read, and where plot blocks and `readSeries` read them back. The registry flushes it on dispose. */
	history?: JobWidgetHistory;
	/** Told once per alert rule and job when the rule's condition first holds; surfaces the alert to the job's owner. */
	notify?: (job: AsyncJob, alert: JobWidgetAlertFired) => void;
}

const DEFAULTS = {
	refreshMs: 1000,
	minIngestMs: 250,
	authorAfterMs: 15_000,
	maxInFlight: 2,
	maxAttempts: 3,
	driftLines: 200,
	driftStaleMs: 90_000,
	plotMs: 2000,
} as const;

/** Lines a source needs before its output is worth a spec. */
const MIN_AUTHOR_LINES = 3;

interface WidgetEntry {
	job: AsyncJob;
	runtime: JobWidgetRuntime;
	view: JobWidgetView;
	/** `JSON.stringify(view)`, to tell a changed view from a recomputed identical one. */
	viewKey: string;
	lastIngestAt: number;
	shown: boolean;
	/** Settled and flushed: the view never changes again. */
	frozen: boolean;
	attempts: number;
	/** No model can write specs: stop asking. */
	authorUnavailable: boolean;
	request?: AbortController;
	/** Whether the installed spec was written knowing the task's `watch` hint. */
	specHadWatch: boolean;
	/**
	 * Set once the author declined (`skip`): the task's `watch` hint at the
	 * time, `""` without one. A command's job is never asked again; a task's
	 * is asked again once its subagent names something else to watch.
	 */
	skippedWatch?: string;
	/** A spec dropped for no longer fitting the output, sent back as rejected with the next request. */
	misfit?: { answer: string; errors: string[] };
	/** Set once the caption was decided: requested, or found unneeded. */
	captionAsked?: boolean;
	caption?: string;
	/** Alerts that fired, oldest first, and the rules (`field op value`) that did: a rule fires once per job, across specs. */
	alerts: JobWidgetAlert[];
	alertRules: Set<string>;
	/** Plot blocks read back from the history, by position in the installed spec's blocks. */
	plots: Map<number, JobWidgetPlotBlock>;
	/** Numbers reached the history since the plots were last read. */
	plotDirty: boolean;
	plotLoading: boolean;
	plotAt: number;
}

/** {@link JobWidgetRegistry} for one root `AsyncJobManager`. */
export class JobWidgets implements JobWidgetRegistry {
	readonly #entries = new Map<string, WidgetEntry>();
	/** Cancels in-flight caption requests on dispose. */
	readonly #disposal = new AbortController();
	readonly #listeners = new Set<() => void>();
	readonly #author: JobWidgetAuthor | undefined;
	readonly #captioner: JobCaptionWriter | undefined;
	readonly #enabled: () => boolean;
	readonly #now: () => number;
	readonly #options: Required<
		Omit<JobWidgetsOptions, "author" | "captioner" | "enabled" | "now" | "history" | "notify">
	>;
	readonly #history: JobWidgetHistory | undefined;
	readonly #onAlert: JobWidgetsOptions["notify"];
	#inFlight = 0;
	#timer: NodeJS.Timeout | undefined;
	#disposed = false;

	constructor(options: JobWidgetsOptions = {}) {
		this.#author = options.author;
		this.#captioner = options.captioner;
		this.#enabled = options.enabled ?? (() => true);
		this.#now = options.now ?? Date.now;
		this.#history = options.history;
		this.#onAlert = options.notify;
		this.#options = {
			refreshMs: options.refreshMs ?? DEFAULTS.refreshMs,
			minIngestMs: options.minIngestMs ?? DEFAULTS.minIngestMs,
			authorAfterMs: options.authorAfterMs ?? DEFAULTS.authorAfterMs,
			maxInFlight: options.maxInFlight ?? DEFAULTS.maxInFlight,
			maxAttempts: options.maxAttempts ?? DEFAULTS.maxAttempts,
			driftLines: options.driftLines ?? DEFAULTS.driftLines,
			driftStaleMs: options.driftStaleMs ?? DEFAULTS.driftStaleMs,
			plotMs: options.plotMs ?? DEFAULTS.plotMs,
		};
	}

	view(job: AsyncJob): JobWidgetView | undefined {
		if (this.#disposed || !job.widgetInputs) return undefined;
		if (!this.#enabled()) {
			this.#entries.get(job.id)?.request?.abort();
			this.#syncTimer();
			return undefined;
		}
		const entry = this.#entry(job);
		entry.shown = true;
		this.#refresh(entry, false);
		this.#syncTimer();
		return entry.view;
	}

	requestCaption(job: AsyncJob): void {
		if (this.#disposed || !job.widgetInputs || job.status !== "running" || !this.#enabled()) return;
		let brief: JobWidgetBrief;
		try {
			brief = job.widgetInputs.brief();
		} catch (error) {
			logger.warn("Job caption brief failed", { jobId: job.id, error: String(error) });
			return;
		}
		this.#maybeCaption(this.#entry(job), brief, this.#now());
	}

	/** The job's entry, made fresh for a job not seen before or a new job reusing its id. */
	#entry(job: AsyncJob): WidgetEntry {
		const existing = this.#entries.get(job.id);
		if (existing?.job === job) return existing;
		existing?.request?.abort();
		const runtime = new JobWidgetRuntime(undefined, job.startTime, this.#now);
		const entry: WidgetEntry = {
			job,
			runtime,
			view: runtime.view({ label: jobDisplayLabel(job), authoring: false }),
			viewKey: "",
			lastIngestAt: Number.NEGATIVE_INFINITY,
			shown: false,
			frozen: false,
			attempts: 0,
			authorUnavailable: false,
			specHadWatch: false,
			alerts: [],
			alertRules: new Set(),
			plots: new Map(),
			plotDirty: false,
			plotLoading: false,
			plotAt: Number.NEGATIVE_INFINITY,
		};
		this.#entries.set(job.id, entry);
		return entry;
	}

	caption(job: AsyncJob): string | undefined {
		const entry = this.#entries.get(job.id);
		return entry?.job === job && this.#enabled() ? entry.caption : undefined;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		this.#syncTimer();
		return () => {
			this.#listeners.delete(listener);
			this.#syncTimer();
		};
	}

	forget(jobId: string): void {
		this.#history?.forget(jobId);
		const entry = this.#entries.get(jobId);
		if (!entry) return;
		entry.request?.abort();
		this.#entries.delete(jobId);
		this.#syncTimer();
	}

	/**
	 * Every series the job's widget read, at full resolution; survives the job's eviction and a session reload.
	 * Empty without a history. `since` is the job's start time, for a job id an earlier process reused.
	 */
	async readSeries(jobId: string, since?: number): Promise<HistorySeries[]> {
		return (await this.#history?.readSeries(jobId, since)) ?? [];
	}

	dispose(): void {
		this.#disposed = true;
		for (const entry of this.#entries.values()) entry.request?.abort();
		this.#disposal.abort();
		this.#entries.clear();
		this.#listeners.clear();
		this.#syncTimer();
		void this.#history?.dispose();
	}

	/**
	 * Read new output and recompute the view, at most every `minIngestMs`
	 * unless `force`; a settled job gets one final flushing read and freezes.
	 * Returns whether the view changed.
	 */
	#refresh(entry: WidgetEntry, force: boolean): boolean {
		if (entry.frozen) return false;
		const now = this.#now();
		const settled = entry.job.status !== "running";
		if (!settled && !force && now - entry.lastIngestAt < this.#options.minIngestMs) return false;
		entry.lastIngestAt = now;
		const inputs = entry.job.widgetInputs;
		if (!inputs) return false;
		let brief: JobWidgetBrief;
		try {
			const read = entry.runtime.ingest(inputs.sources(), settled);
			this.#drain(entry, false);
			if (read) this.#dropMisfit(entry);
			brief = inputs.brief();
		} catch (error) {
			logger.warn("Job widget refresh failed", { jobId: entry.job.id, error: String(error) });
			return false;
		}
		if (settled) {
			entry.frozen = true;
			entry.request?.abort();
			this.#maybePlots(entry, now, true);
		} else {
			this.#maybeAuthor(entry, brief, now);
			this.#maybeCaption(entry, brief, now);
			this.#maybePlots(entry, now, false);
		}
		return this.#recompute(entry, brief);
	}

	#recompute(entry: WidgetEntry, brief: JobWidgetBrief): boolean {
		const view = entry.runtime.view({
			label: jobDisplayLabel(entry.job),
			stage: brief.stage,
			// A subagent's tool results are file contents and search hits; only a command's newest line says what it does.
			lineStage: brief.kind === "bash",
			authoring: entry.request !== undefined,
			plots: entry.plots,
			alerts: entry.alerts,
		});
		const key = JSON.stringify(view);
		if (key === entry.viewKey) return false;
		entry.view = view;
		entry.viewKey = key;
		return true;
	}

	/**
	 * Start a spec request when the job is old and talkative enough, or
	 * re-author a spec that stopped fitting. A subagent's job waits for its
	 * `watch` hint: most subagents read and edit code, and only the subagent
	 * knows whether some output of its work shows progress.
	 */
	#maybeAuthor(entry: WidgetEntry, brief: JobWidgetBrief, now: number): void {
		if (!this.#enabled() || !this.#author || entry.request || entry.authorUnavailable || !entry.shown) return;
		if (entry.attempts >= this.#options.maxAttempts || this.#inFlight >= this.#options.maxInFlight) return;
		if (now - entry.job.startTime < this.#options.authorAfterMs) return;
		if (brief.kind === "task" && !brief.watch) return;
		const skipped = entry.skippedWatch;
		if (skipped !== undefined && (brief.kind !== "task" || skipped === brief.watch)) return;
		const runtime = entry.runtime;
		let previous: JobWidgetAuthorRequest["previous"];
		if (runtime.spec) {
			const reason = this.#reauthorReason(entry, brief, now);
			if (!reason) return;
			previous = { spec: runtime.spec, reason };
		} else if (brief.kind === "bash" && !runtime.samples().some(sample => sample.lines >= MIN_AUTHOR_LINES)) {
			return;
		}
		void this.#writeSpec(entry, brief, previous);
	}

	/** Ask once for the caption of a shown command that needs explaining, once the job is old enough. */
	#maybeCaption(entry: WidgetEntry, brief: JobWidgetBrief, now: number): void {
		const command = brief.command;
		if (entry.captionAsked || !this.#captioner || brief.kind !== "bash" || !command) return;
		if (now - entry.job.startTime < this.#options.authorAfterMs || this.#inFlight >= this.#options.maxInFlight)
			return;
		entry.captionAsked = true;
		if (needsJobCaption(command)) void this.#writeCaption(entry, { ...brief, command });
	}

	async #writeCaption(entry: WidgetEntry, brief: JobWidgetBrief & { command: string }): Promise<void> {
		this.#inFlight += 1;
		try {
			// Normalized here, so an injected writer's raw reply is as safe to render as the model's.
			entry.caption = normalizeJobCaption((await this.#captioner?.(brief, this.#disposal.signal)) ?? "");
			if (entry.caption) this.#notify();
		} catch (error) {
			if (!this.#disposed) logger.debug("Job caption failed", { jobId: entry.job.id, error: String(error) });
		} finally {
			this.#inFlight -= 1;
		}
	}

	#reauthorReason(entry: WidgetEntry, brief: JobWidgetBrief, now: number): string | undefined {
		if (brief.watch && !entry.specHadWatch) return `the subagent now says what to watch: ${brief.watch}`;
		const runtime = entry.runtime;
		if (runtime.unmatchedLines < this.#options.driftLines) return undefined;
		const newest = runtime.lastMatchAt;
		if (newest !== undefined && now - newest <= this.#options.driftStaleMs) return undefined;
		return `no rule matched the last ${runtime.unmatchedLines} lines`;
	}

	/** One spec request (plus one retry on a rejected answer); installs the spec when it validates. */
	async #writeSpec(
		entry: WidgetEntry,
		brief: JobWidgetBrief,
		previous: JobWidgetAuthorRequest["previous"],
	): Promise<void> {
		const author = this.#author;
		if (!author) return;
		const controller = new AbortController();
		entry.request = controller;
		entry.attempts += 1;
		this.#inFlight += 1;
		if (this.#recompute(entry, brief)) this.#notify();
		const samples = entry.runtime.samples();
		const request: JobWidgetAuthorRequest = {
			jobId: entry.job.id,
			brief,
			sources: samples,
			previous,
			...(entry.misfit ? { rejected: entry.misfit } : {}),
		};
		entry.misfit = undefined;
		// Where a spec's constant totals and targets may come from, besides the samples.
		const stated = [brief.command, brief.task, brief.intent, brief.watch, brief.stage].filter(Boolean).join("\n");
		let installable: JobWidgetRuntime | undefined;
		try {
			for (let round = 0; round < 2 && !installable; round++) {
				const answer = await author(request, controller.signal);
				if (controller.signal.aborted || !this.#enabled()) return;
				if (answer === undefined) {
					entry.authorUnavailable = true;
					break;
				}
				const skip = jobWidgetSkip(answer);
				if (skip !== undefined) {
					logger.debug("Job widget declined", { jobId: entry.job.id, reason: skip });
					entry.skippedWatch = brief.watch ?? "";
					break;
				}
				const checked = validateJobWidgetSpec(answer, sampleLines(samples), stated);
				let errors: string[];
				if (checked.ok) {
					// The samples are a few lines; what else a loose rule matches shows only on the whole output.
					const candidate = this.#build(entry.job, checked.spec);
					errors = candidate.problems();
					if (errors.length === 0) installable = candidate;
				} else {
					errors = checked.errors;
				}
				if (errors.length > 0) {
					logger.debug("Job widget spec rejected", { jobId: entry.job.id, errors });
					request.rejected = { answer: JSON.stringify(answer), errors };
				}
			}
		} catch (error) {
			if (!controller.signal.aborted) {
				logger.debug("Job widget spec request failed", { jobId: entry.job.id, error: String(error) });
			}
		} finally {
			this.#inFlight -= 1;
			if (entry.request === controller) entry.request = undefined;
		}
		if (controller.signal.aborted || !this.#enabled() || this.#entries.get(entry.job.id) !== entry) return;
		if (installable) this.#install(entry, installable, brief);
		if (this.#recompute(entry, brief)) this.#notify();
		this.#syncTimer();
	}

	/** A runtime driven by `spec` (none: the fallback) that has read every source from its oldest retained text. */
	#build(job: AsyncJob, spec: JobWidgetSpec | undefined): JobWidgetRuntime {
		const runtime = new JobWidgetRuntime(spec, job.startTime, this.#now);
		const inputs = job.widgetInputs;
		try {
			if (inputs) runtime.ingest(inputs.sources(), job.status !== "running");
		} catch (error) {
			logger.warn("Job widget refresh failed", { jobId: job.id, error: String(error) });
		}
		return runtime;
	}

	/** Drive the widget by a runtime `#build` made and `problems()` cleared. */
	#install(entry: WidgetEntry, runtime: JobWidgetRuntime, brief: JobWidgetBrief): void {
		logger.debug("Job widget spec installed", { jobId: entry.job.id, spec: runtime.spec });
		entry.runtime = runtime;
		entry.plots = new Map();
		entry.specHadWatch = brief.watch !== undefined && brief.watch.length > 0;
		entry.lastIngestAt = this.#now();
		// The new runtime read the output from its start: history keeps the series it already has.
		this.#drain(entry, true);
		this.#maybePlots(entry, entry.lastIngestAt, true);
	}

	/** Append what the runtime read since the last call to the job's history, and surface the alerts that newly fired. */
	#drain(entry: WidgetEntry, replay: boolean): void {
		const samples = entry.runtime.takeSamples();
		if (samples.length > 0 && this.#history) {
			this.#history.record(entry.job.id, samples, { replay });
			entry.plotDirty = true;
		}
		for (const alert of entry.runtime.takeAlerts()) {
			if (entry.alertRules.has(alert.rule)) continue;
			entry.alertRules.add(alert.rule);
			entry.alerts.push({ message: alert.message, at: alert.at });
			try {
				this.#onAlert?.(entry.job, alert);
			} catch (error) {
				logger.warn("Job widget alert notice failed", { jobId: entry.job.id, error: String(error) });
			}
		}
	}

	/** Read the plot blocks' series back from the history when new numbers reached it, at most every `plotMs` unless `force`. */
	#maybePlots(entry: WidgetEntry, now: number, force: boolean): void {
		const spec = entry.runtime.spec;
		if (!this.#history || !spec || !entry.plotDirty || entry.plotLoading) return;
		if (!spec.blocks.some(block => block.kind === "plot")) return;
		if (!force && now - entry.plotAt < this.#options.plotMs) return;
		entry.plotDirty = false;
		entry.plotLoading = true;
		entry.plotAt = now;
		void this.#loadPlots(entry, this.#history, spec);
	}

	async #loadPlots(entry: WidgetEntry, history: JobWidgetHistory, spec: JobWidgetSpec): Promise<void> {
		try {
			const series = await history.readSeries(entry.job.id, entry.job.startTime);
			if (this.#disposed || this.#entries.get(entry.job.id) !== entry || entry.runtime.spec !== spec) return;
			entry.plots = new Map(
				spec.blocks.flatMap((block, index) =>
					block.kind === "plot" ? [[index, buildPlotBlock(block, series)] as const] : [],
				),
			);
			const brief = entry.job.widgetInputs?.brief();
			if (brief && this.#recompute(entry, brief)) this.#notify();
		} catch (error) {
			if (!this.#disposed) logger.debug("Job widget plot failed", { jobId: entry.job.id, error: String(error) });
		} finally {
			entry.plotLoading = false;
			// A frozen widget has no later refresh to pick up the numbers that arrived meanwhile.
			if (entry.frozen && !this.#disposed) this.#maybePlots(entry, this.#now(), true);
		}
	}

	/**
	 * Fall back from a spec that new output shows draws something other than
	 * progress (see `JobWidgetRuntime.problems`), so a misfit never reaches the
	 * screen; the next request sends it back with why.
	 */
	#dropMisfit(entry: WidgetEntry): void {
		const { spec } = entry.runtime;
		if (!spec) return;
		const errors = entry.runtime.problems();
		if (errors.length === 0) return;
		logger.debug("Job widget spec dropped", { jobId: entry.job.id, errors });
		entry.misfit = { answer: JSON.stringify(spec), errors };
		entry.runtime = this.#build(entry.job, undefined);
	}

	#notify(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("Job widget listener failed", { error: String(error) });
			}
		}
	}

	/** Shown widgets whose views can still change. */
	#hasLiveWidgets(): boolean {
		for (const entry of this.#entries.values()) if (entry.shown && !entry.frozen) return true;
		return false;
	}

	#syncTimer(): void {
		const wanted = !this.#disposed && this.#enabled() && this.#listeners.size > 0 && this.#hasLiveWidgets();
		if (wanted && !this.#timer) {
			this.#timer = setInterval(() => this.#tick(), this.#options.refreshMs);
			this.#timer.unref();
		} else if (!wanted && this.#timer) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
	}

	#tick(): void {
		if (!this.#enabled()) {
			for (const entry of this.#entries.values()) entry.request?.abort();
			this.#syncTimer();
			return;
		}
		let changed = false;
		for (const entry of this.#entries.values()) {
			if (!entry.shown || entry.frozen) continue;
			if (this.#refresh(entry, true)) changed = true;
		}
		if (changed) this.#notify();
		this.#syncTimer();
	}
}
