import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { inspectAsyncJob } from "@oh-my-pi/pi-coding-agent/session/async-job-views";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { setAgentDir, TempDir, untilAborted } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

let temp: TempDir;
let settingsState: SettingsTestState;
const managers: AsyncJobManager[] = [];

beforeEach(() => {
	settingsState = beginSettingsTest();
	temp = TempDir.createSync("@eval-job-log-");
	setAgentDir(path.join(temp.path(), "agent"));
});

afterEach(async () => {
	await Promise.all(managers.splice(0).map(manager => manager.dispose()));
	await disposeAllVmContexts();
	restoreSettingsTestState(settingsState);
	temp.removeSync();
});

describe("eval job inspection log", () => {
	it("carries the spill file once the cell's output outgrows the inline tail", async () => {
		const gate = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "gate",
			label: "Gate",
			description: "Holds the cell open",
			parameters: type({}),
			async execute(_id, _args, signal) {
				await untilAborted(signal, () => gate.promise);
				return { content: [{ type: "text", text: "open" }] };
			},
		};
		const id = `job-log-${crypto.randomUUID()}`;
		const spillPath = path.join(temp.path(), "spill.log");
		const manager = new AsyncJobManager({});
		managers.push(manager);
		const session: ToolSession = {
			cwd: temp.path(),
			hasUI: false,
			settings: Settings.isolated({
				"eval.autoProvision": false,
				"eval.autoBackground.enabled": true,
				"eval.autoBackground.thresholdMs": 10,
			}),
			asyncJobManager: manager,
			getAgentId: () => "main",
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => null,
			getSessionId: () => id,
			getEvalSessionId: () => id,
			getToolByName: name => (name === tool.name ? tool : undefined),
			allocateOutputArtifact: async () => ({ id: "0", path: spillPath }),
		};
		const evalTool = new EvalTool(session);
		const started = await evalTool.execute("spill", {
			language: "js",
			code: "for (let i = 0; i < 4000; i++) print('line ' + i + ' ' + 'x'.repeat(40));\nawait tool.gate({});",
			timeout: 0,
		});
		const jobId = started.details?.async?.jobId;
		expect(jobId).toBeDefined();
		try {
			// The cell runs in a real Bun worker with its own clock; host fake timers cannot drive its spill.
			const deadline = Date.now() + 5_000;
			while (!inspectAsyncJob(manager, "main", jobId!)?.logPath && Date.now() < deadline) await Bun.sleep(5);
			expect(inspectAsyncJob(manager, "main", jobId!)?.logPath).toBe(spillPath);
		} finally {
			gate.resolve();
			await manager.waitForAll();
		}
		expect(await fs.readFile(spillPath, "utf8")).toContain("line 3999");
	});
});
