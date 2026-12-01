import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { JOB_HISTORY_MAX_ENTRIES, readJobHistory } from "@oh-my-pi/pi-coding-agent/async/job-history";
import { AsyncJobManager, type AsyncJobProcess } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

function process(command: string, logPath?: string): AsyncJobProcess {
	return { command, cwd: "/work", pids: () => [], logPath: () => logPath };
}

describe("job history", () => {
	let dir: TempDir;
	let manager: AsyncJobManager;

	beforeEach(() => {
		dir = TempDir.createSync("@pi-job-history-");
		manager = new AsyncJobManager({ historyDir: () => dir.path(), onJobComplete: async () => {} });
	});

	afterEach(async () => {
		manager.cancelAll();
		await manager.dispose({ timeoutMs: 1_000 });
		dir.removeSync();
	});

	it("records completed, failed and cancelled jobs as they settle, newest first", async () => {
		const completed = manager.register("bash", "echo ok", async () => "ok", {
			ownerId: "main",
			intent: "say ok",
			process: process("echo ok", "/tmp/ok.log"),
		});
		await manager.getJob(completed)!.promise;

		const failed = manager.register(
			"bash",
			"false",
			async ({ reportProgress }) => {
				await reportProgress("boom", { exitCode: 2 });
				throw new Error("boom");
			},
			{ process: process("false") },
		);
		await manager.getJob(failed)!.promise;

		const gate = Promise.withResolvers<void>();
		const cancelled = manager.register(
			"task",
			"worker",
			async ({ signal }) => {
				signal.addEventListener("abort", () => gate.resolve(), { once: true });
				await gate.promise;
				return "stopped";
			},
			{ agentId: "Worker" },
		);
		manager.cancel(cancelled);
		await manager.getJob(cancelled)!.promise;

		const history = await readJobHistory(dir.path(), 10);
		expect(history.map(entry => [entry.id, entry.status])).toEqual([
			[cancelled, "cancelled"],
			[failed, "failed"],
			[completed, "completed"],
		]);
		expect(history[0]).toMatchObject({ type: "task", label: "worker", agentId: "Worker" });
		expect(history[1]).toMatchObject({ type: "bash", command: "false", cwd: "/work", exitCode: 2 });
		expect(history[2]).toMatchObject({
			type: "bash",
			label: "echo ok",
			intent: "say ok",
			command: "echo ok",
			cwd: "/work",
			exitCode: 0,
			ownerId: "main",
			logPath: "/tmp/ok.log",
		});
		expect(history[2].endTime).toBeGreaterThanOrEqual(history[2].startTime);
		expect((await readJobHistory(dir.path(), 2)).map(entry => entry.id)).toEqual([cancelled, failed]);
	});

	it("keeps only the newest 500 entries", async () => {
		const total = JOB_HISTORY_MAX_ENTRIES + 5;
		for (let i = 0; i < total; i++) manager.publishCompleted("eval", `job ${i}`, { text: "" }, { id: `j${i}` });

		const history = await readJobHistory(dir.path(), total);
		expect(history).toHaveLength(JOB_HISTORY_MAX_ENTRIES);
		expect(history[0].id).toBe(`j${total - 1}`);
		expect(history.at(-1)?.id).toBe("j5");
		const lines = (await Bun.file(path.join(dir.path(), "jobs-history.jsonl")).text()).trimEnd().split("\n");
		expect(lines).toHaveLength(JOB_HISTORY_MAX_ENTRIES);
	});

	it("skips a torn trailing line", async () => {
		manager.publishFailed("eval", "bad", "nope", { id: "j1" });
		await readJobHistory(dir.path(), 1);
		await fs.appendFile(path.join(dir.path(), "jobs-history.jsonl"), '{"id":"j2","typ');

		expect((await readJobHistory(dir.path(), 10)).map(entry => entry.id)).toEqual(["j1"]);
	});

	it("records a foreground job only once it is promoted to the background", async () => {
		const released = manager.register("bash", "quick", async () => "done", { foreground: true });
		await manager.getJob(released)!.promise;
		manager.releaseForegroundJob(released);

		const promoted = manager.register("bash", "slow", async () => "done", { foreground: true });
		await manager.getJob(promoted)!.promise;
		manager.backgroundJob(promoted);

		expect((await readJobHistory(dir.path(), 10)).map(entry => entry.id)).toEqual([promoted]);
	});
});
