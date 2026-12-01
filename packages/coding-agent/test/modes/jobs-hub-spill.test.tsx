/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import { JobLogReader } from "../../src/modes/job-log-reader";
import { asyncJobTree, inspectAsyncJob } from "../../src/session/async-job-views";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import { JobsPanel, type JobsPanelSource } from "../../src/ui/overlays/pickers/jobs-panel";
import { keyFromRaw } from "../ui/overlays/pickers/harness";

const ROWS = 6000;

let dir: TempDir;
let manager: AsyncJobManager;

beforeEach(() => {
	dir = TempDir.createSync("@omp-jobs-hub-");
	manager = new AsyncJobManager({});
});

afterEach(async () => {
	await manager.dispose();
	await dir.remove();
});

/** Backgrounds a command whose output outgrows the inline tail, and resolves once its spill file is claimed. */
async function startSpillingJob(): Promise<{ jobId: string; logPath: string }> {
	const spillPath = path.join(dir.path(), "spill.log");
	const claimed = Promise.withResolvers<void>();
	const session: ToolSession = {
		cwd: dir.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => "session-spill",
		getSessionSpawns: () => "*",
		asyncJobManager: manager,
		settings: Settings.isolated({}),
		allocateOutputArtifact: async () => {
			claimed.resolve();
			return { id: "0", path: spillPath };
		},
	};
	// The job prints, then idles until `stop` exists, so its log is read while it still runs.
	const started = await new BashTool(session).execute("spill", {
		command: `i=0; while [ $i -lt ${ROWS} ]; do echo "row $i ${"x".repeat(40)}"; i=$((i+1)); done; while [ ! -f stop ]; do sleep 0.05; done`,
		async: true,
		timeout: 0,
	});
	const jobId = started.details?.async?.jobId;
	if (!jobId) throw new Error("expected a background job");
	await claimed.promise;
	// One macrotask: the bash job records the claimed path right after the allocator returns.
	const yielded = Promise.withResolvers<void>();
	setImmediate(yielded.resolve);
	await yielded.promise;
	const logPath = inspectAsyncJob(manager, undefined, jobId)?.logPath;
	expect(logPath).toBe(spillPath);
	return { jobId, logPath: spillPath };
}

it.skipIf(process.platform === "win32")(
	"a running job that spilled shows its whole output in the log view, newest rows at the tail",
	async () => {
		const { jobId, logPath } = await startSpillingJob();
		let watcher: fs.FSWatcher | undefined;
		try {
			// The reader sees the whole history, far beyond the inline tail. The sheet re-reads on its tick;
			// here every change to the spill file does, until the file holds the last row.
			const complete = Promise.withResolvers<void>();
			const reader: JobLogReader = new JobLogReader(() => {
				if (reader.read(logPath)?.includes(`row ${ROWS - 1} `)) complete.resolve();
			});
			watcher = fs.watch(logPath, () => void reader.read(logPath));
			reader.read(logPath);
			await complete.promise;
			const full = reader.read(logPath) ?? "";
			expect(full).toContain("row 0 ");
			expect(full).toContain(`row ${ROWS - 1} `);

			// The real panel, fed by the real session views and that reader, shows the tail in its log view.
			const source: JobsPanelSource = {
				load: () => asyncJobTree(manager, undefined),
				inspect: id => inspectAsyncJob(manager, undefined, id),
				fullLog: key => reader.read(key),
				close() {},
			};
			let dispose = (): void => {};
			createRoot(stop => {
				dispose = stop;
				const [root] = resolveChildren(<JobsPanel source={source} selected={jobId} />)();
				if (!root) throw new Error("missing jobs panel");
				bubbleKey([root], keyFromRaw("l"));
				const tree = JSON.stringify(describeTree(root, staticEnvironment(currentTheme())));
				expect(tree).toContain(`row ${ROWS - 1} `);
			});
			dispose();
			reader.dispose();
		} finally {
			watcher?.close();
			await Bun.write(path.join(dir.path(), "stop"), "");
			await manager.waitForAll();
		}
	},
	15_000,
);
