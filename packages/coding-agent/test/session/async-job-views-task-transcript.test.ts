import { afterEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "../../src/async/job-manager";
import { type AgentRef, AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { inspectAsyncJob } from "../../src/session/async-job-views";

const managers: AsyncJobManager[] = [];
const refs: AgentRef[] = [];

afterEach(async () => {
	for (const ref of refs.splice(0)) AgentRegistry.global().unregister(ref.id, ref);
	await Promise.all(managers.splice(0).map(manager => manager.dispose()));
});

function userMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 0 } as unknown as AgentMessage;
}

function assistantMessage(text: string): AgentMessage {
	return { role: "assistant", content: [{ type: "text", text }], timestamp: 0 } as unknown as AgentMessage;
}

/** A running task job for subagent `Worker`, whose live session holds `messages`. */
function taskJob(messages: AgentMessage[]) {
	const manager = new AsyncJobManager({});
	managers.push(manager);
	const gate = Promise.withResolvers<string>();
	const jobId = manager.register("task", "Worker", () => gate.promise, {
		id: "Worker",
		agentId: "Worker",
		ownerId: "main",
	});
	const registry = AgentRegistry.global();
	refs.push(
		registry.register({
			id: "Worker",
			displayName: "task",
			kind: "sub",
			parentId: "main",
			session: { messages } as unknown as AgentSessionHandle,
		}),
	);
	return { manager, jobId, gate };
}

describe("task job inspection transcript", () => {
	it("keeps the newest messages within the bound", () => {
		const messages = [userMessage("first task prompt")];
		for (let turn = 0; turn < 2_000; turn++) {
			messages.push(assistantMessage(`step ${turn} ${"x".repeat(2_000)}`));
			messages.push(userMessage(`reply ${turn}`));
		}
		const { manager, jobId, gate } = taskJob(messages);
		const transcript = inspectAsyncJob(manager, "main", jobId)?.transcript;
		gate.resolve("done");
		expect(transcript).toBeDefined();
		expect(transcript!.length).toBeLessThanOrEqual(200 * 1024);
		expect(transcript).toContain("step 1999");
		expect(transcript).not.toContain("step 1000 ");
	});

	it("renders again only when the message count changes", () => {
		const messages = [userMessage("go"), assistantMessage("working")];
		const { manager, jobId, gate } = taskJob(messages);
		const first = inspectAsyncJob(manager, "main", jobId)?.transcript;
		expect(inspectAsyncJob(manager, "main", jobId)?.transcript).toBe(first);
		messages.push(assistantMessage("new finding"));
		const grown = inspectAsyncJob(manager, "main", jobId)?.transcript;
		gate.resolve("done");
		expect(first).not.toContain("new finding");
		expect(grown).toContain("new finding");
	});

	it("keeps the last transcript once the subagent's session is gone", () => {
		const { manager, jobId, gate } = taskJob([userMessage("go"), assistantMessage("final words")]);
		const before = inspectAsyncJob(manager, "main", jobId)?.transcript;
		const ref = refs.pop();
		if (ref) AgentRegistry.global().unregister(ref.id, ref);
		const after = inspectAsyncJob(manager, "main", jobId)?.transcript;
		gate.resolve("done");
		expect(before).toContain("final words");
		expect(after).toBe(before);
	});
});
