import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import * as os from "node:os";
import * as path from "node:path";
import { type AsyncJobProcess, AsyncJobError, AsyncJobManager } from "../../src/async/job-manager";
import { readAsyncJobLog } from "../../src/session/async-job-views";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { RemoteAsyncJobManager } from "../../src/thread/services/async-jobs-remote";
import { type RpcApi, type RpcEndpoint, type RpcFrame, RpcLink, type RpcMethod } from "../../src/thread/rpc";

type OwnerApi = { manager: RpcMethod<[], AsyncJobManager> };

function portEndpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame): void => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

let dir = "";
let channel: MessageChannel | undefined;
let manager: AsyncJobManager | undefined;
const bodies: PromiseWithResolvers<string>[] = [];

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "async-jobs-log-"));
});

afterEach(async () => {
	for (const body of bodies.splice(0)) body.resolve("done");
	await manager?.dispose({ timeoutMs: 100 });
	manager = undefined;
	channel?.port1.close();
	channel = undefined;
	await fs.rm(dir, { recursive: true, force: true });
});

/** Main's manager and a worker-side proxy of it over an in-process link pair. */
async function connect(): Promise<{
	main: AsyncJobManager;
	remote: RemoteAsyncJobManager;
	worker: RpcLink<RpcApi, OwnerApi>;
}> {
	const pair = new MessageChannel();
	channel = pair;
	const main = new AsyncJobManager({});
	manager = main;
	const owner = new RpcLink<OwnerApi, RpcApi>(portEndpoint(pair.port1), { name: "main" });
	const worker = new RpcLink<RpcApi, OwnerApi>(portEndpoint(pair.port2), { name: "worker" });
	asyncJobsThreadService.installMain?.({ threadId: "w1", link: owner } as never);
	asyncJobsThreadService.installWorker?.(worker as never);
	owner.handle("manager", () => main);
	const remote = await worker.call("manager");
	if (!(remote instanceof RemoteAsyncJobManager)) throw new Error("expected a remote job manager");
	return { main, remote, worker };
}

/** Registers a never-finishing job on `jobs` whose process spills to `logPath`; returns its id. */
function registerSpilling(jobs: Pick<AsyncJobManager, "register">, logPath: string | undefined): string {
	const body = Promise.withResolvers<string>();
	bodies.push(body);
	const process: AsyncJobProcess = { command: "spill", cwd: dir, pids: () => [], logPath: () => logPath };
	return jobs.register("bash", "spill", () => body.promise, { process });
}

describe("readJobLog over the async-jobs protocol", () => {
	it("serves the host's file to a remote proxy, then only what was appended", async () => {
		const { main, remote } = await connect();
		const file = path.join(dir, "job.log");
		await Bun.write(file, "one\ntwo\n");
		const id = registerSpilling(main, file);

		const first = await remote.readJobLog(id, { maxBytes: 1024 });
		expect(first).toEqual({ text: "one\ntwo\n", size: 8, truncatedHead: false });

		await Bun.write(file, "one\ntwo\nthree\n");
		const next = await remote.readJobLog(id, { fromByte: first.size, maxBytes: 1024 });
		expect(next).toEqual({ text: "three\n", size: 14, truncatedHead: false });

		expect(await remote.readJobLog(id, { fromByte: next.size, maxBytes: 1024 })).toEqual({
			text: "",
			size: 14,
			truncatedHead: false,
		});
	});

	it("keeps the newest maxBytes and says the head was cut", async () => {
		const { main, remote } = await connect();
		const file = path.join(dir, "big.log");
		await Bun.write(file, "0123456789abcdef");
		const id = registerSpilling(main, file);

		expect(await remote.readJobLog(id, { maxBytes: 6 })).toEqual({ text: "abcdef", size: 16, truncatedHead: true });
		// A reader that fell more than maxBytes behind gets the newest bytes and the same flag.
		expect(await remote.readJobLog(id, { fromByte: 2, maxBytes: 6 })).toEqual({
			text: "abcdef",
			size: 16,
			truncatedHead: true,
		});
		// A range that fits is not truncated, whatever the file's length.
		expect(await remote.readJobLog(id, { fromByte: 12, maxBytes: 6 })).toEqual({
			text: "cdef",
			size: 16,
			truncatedHead: false,
		});
	});

	it("restarts from the start when the file shrank below fromByte", async () => {
		const { main, remote } = await connect();
		const file = path.join(dir, "shrunk.log");
		await Bun.write(file, "new\n");
		const id = registerSpilling(main, file);
		expect(await remote.readJobLog(id, { fromByte: 100, maxBytes: 1024 })).toEqual({
			text: "new\n",
			size: 4,
			truncatedHead: false,
		});
	});

	it("does not split a character a writer has only half written", async () => {
		const { main, remote } = await connect();
		const file = path.join(dir, "utf8.log");
		const bytes = Buffer.from("ab€", "utf8");
		await Bun.write(file, bytes.subarray(0, 4));
		const id = registerSpilling(main, file);

		const half = await remote.readJobLog(id, { maxBytes: 1024 });
		expect(half).toEqual({ text: "ab", size: 2, truncatedHead: false });
		await Bun.write(file, bytes);
		expect(await remote.readJobLog(id, { fromByte: half.size, maxBytes: 1024 })).toEqual({
			text: "€",
			size: 5,
			truncatedHead: false,
		});
	});

	it("rejects with AsyncJobError for an unknown job, a job without a log, and a missing file", async () => {
		const { main, remote } = await connect();
		const unspilled = registerSpilling(main, undefined);
		const missing = registerSpilling(main, path.join(dir, "gone.log"));

		for (const [id, message] of [
			["bg_missing", "has no log"],
			[unspilled, "has no log"],
			[missing, "Cannot read the log"],
		] as const) {
			const error = await remote.readJobLog(id, { maxBytes: 1024 }).then(
				() => undefined,
				(reason: unknown) => reason,
			);
			expect(error).toBeInstanceOf(AsyncJobError);
			expect((error as Error).message).toContain(message);
		}
	});

	it("scopes a session's log read to the jobs in its tree", async () => {
		const { main } = await connect();
		const file = path.join(dir, "owned.log");
		await Bun.write(file, "mine\n");
		const id = registerSpilling(main, file);
		expect(await readAsyncJobLog(main, undefined, id, { maxBytes: 1024 })).toMatchObject({ text: "mine\n" });
		await expect(readAsyncJobLog(main, undefined, "bg_nope", { maxBytes: 1024 })).rejects.toBeInstanceOf(
			AsyncJobError,
		);
	});
});
