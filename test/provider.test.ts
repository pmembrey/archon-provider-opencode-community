import { expect, test } from "bun:test";
import type {
	AgentDefinition,
	MessageChunk,
	SendQueryOptions,
} from "@archon/provider-contract";
import type { ModelRef } from "@opencode/client";
import manifest from "../archon-plugin.json";
import { descriptor } from "../src/descriptor";
import { createProvider, type SessionRunner } from "../src/provider";

const agent = (model?: string): AgentDefinition => ({
	description: "reader",
	prompt: "read",
	model,
});
const collect = async (
	runner: SessionRunner,
	options: SendQueryOptions,
	resume?: string,
) =>
	Array.fromAsync(
		createProvider(runner).sendQuery("work", "/tmp", resume, options),
	);

test("manifest and wire descriptor agree on the provider ID and protocol", () => {
	expect(descriptor.id).toBe(manifest.name);
	expect(manifest.executable).toBe(`archon-provider-${descriptor.id}`);
	expect(descriptor.protocol).toBe(6);
	expect(descriptor.capabilities.toolRestrictions).toBe(false);
});

test("assistant model and named agent overrides retain native slash-containing IDs", async () => {
	const seen: ModelRef[] = [];
	const runner: SessionRunner = async function* (args) {
		seen.push(args.model);
		yield { type: "result", sessionId: "s" };
	};
	const padded = " self / owner/model\r\n";
	expect(
		new RegExp(descriptor.configSchema.properties.model.pattern).test(padded),
	).toBe(true);
	await collect(runner, { assistantConfig: { model: padded } });
	await collect(runner, {
		model: "base/default",
		nodeConfig: { agents: { reader: agent("self/owner/override") } },
	});
	expect(seen).toEqual([
		{ providerID: "self", id: "owner/model" },
		{ providerID: "self", id: "owner/override" },
	]);
});

test("invalid model and unsupported capabilities fail before dispatch", async () => {
	let calls = 0;
	const runner: SessionRunner = async function* () {
		calls++;
		yield { type: "result" };
	};
	for (const options of [
		{},
		{
			model: "foo/bar",
			userCredentials: [
				{ kind: "api_key" as const, vendor: "fixture", key: "fixture-only" },
			],
		},
		{ model: "foo/bar", userCredentialEnvKeys: ["FIXTURE_KEY"] },
		{ model: "/model" },
		{ model: "provider/ " },
		{ model: "missing-backend" },
		{ model: "foo/bar", nodeConfig: { skills: ["ambient"] } },
		{
			model: "foo/bar",
			execContext: { kind: "container" as const, containerId: "c" },
		},
	]) {
		const chunks = await collect(runner, options);
		expect(chunks).toMatchObject([
			{ type: "result", isError: true },
			{ type: "settled" },
		]);
	}
	expect(calls).toBe(0);
});

test("multi-agent runs start concurrently and report ordered text, scoped tools, usage and keyed answers", async () => {
	const started: string[] = [];
	const both = Promise.withResolvers<void>();
	const runner: SessionRunner = async function* ({ agent, resumeSessionId }) {
		expect(resumeSessionId).toBeUndefined();
		const name = agent!.key;
		started.push(name);
		if (started.length === 2) both.resolve();
		await both.promise;
		if (name === "first") await Bun.sleep(10);
		yield { type: "session", sessionId: name };
		yield { type: "tool_call", toolCallId: "1", name: "read" };
		yield { type: "tool_call_update", toolCallId: "1", status: "completed" };
		yield { type: "agent_thought_chunk", text: `thinking ${name}` };
		yield { type: "agent_message_chunk", text: `answer ${name}` };
		yield {
			type: "result",
			sessionId: name,
			tokens: { input: 1, output: 2, total: 3 },
			cost: 0.5,
			structuredOutput: { name },
		};
	};
	const chunks = await collect(
		runner,
		{
			model: "custom/group/id",
			nodeConfig: {
				nodeId: "compare",
				agents: { first: agent(), second: agent() },
			},
		},
		"prior",
	);
	expect(started).toEqual(["first", "second"]);
	expect(chunks.filter((c) => c.type === "session")).toHaveLength(0);
	expect(
		chunks
			.filter((c) => c.type === "tool_call")
			.map((c) => c.toolCallId)
			.sort(),
	).toEqual(["first:1", "second:1"]);
	expect(
		chunks
			.filter((c) => c.type === "tool_call_update")
			.map((c) => c.toolCallId)
			.sort(),
	).toEqual(["first:1", "second:1"]);
	expect(chunks.find((c) => c.type === "agent_message_chunk")?.text).toBe(
		"## first\n\n<thinking>\nthinking first\n</thinking>\n\nanswer first\n\n---\n\n## second\n\n<thinking>\nthinking second\n</thinking>\n\nanswer second",
	);
	expect(chunks.at(-2)).toEqual({
		type: "result",
		resumed: false,
		tokens: { input: 2, output: 4, total: 6 },
		cost: 1,
		structuredOutput: { first: { name: "first" }, second: { name: "second" } },
	});
	expect(chunks.at(-1)).toEqual({ type: "settled" });
});

test("a failed agent cancels its sibling and keeps the typed failure and partial cost", async () => {
	let cleaned = false;
	const ready = Promise.withResolvers<void>();
	const runner: SessionRunner = async function* ({ agent, options }) {
		if (agent!.key === "fails") {
			await ready.promise;
			yield {
				type: "result",
				cost: 1,
				isError: true,
				failure: { class: "auth", evidence: "HTTP 401" },
			};
		} else {
			try {
				ready.resolve();
				await new Promise<void>((_, reject) =>
					options.abortSignal!.addEventListener(
						"abort",
						() => reject(options.abortSignal!.reason),
						{ once: true },
					),
				);
			} finally {
				cleaned = true;
			}
		}
	};
	const chunks = await collect(runner, {
		model: "custom/id",
		nodeConfig: {
			nodeId: "test",
			agents: { fails: agent(), blocked: agent() },
		},
	});
	expect(cleaned).toBe(true);
	expect(chunks.at(-2)).toMatchObject({
		type: "result",
		failure: { class: "auth", evidence: expect.stringContaining("HTTP 401") },
		cost: 1,
	});
});

test("a truncated session yields a typed failure before settlement", async () => {
	const runner: SessionRunner = async function* () {
		yield { type: "session", sessionId: "s" };
	};
	const chunks = await collect(runner, { model: "custom/id" });
	expect(chunks.at(-2)).toMatchObject({
		type: "result",
		isError: true,
		failure: { class: "unknown" },
	});
});

test("cancellation never reports settlement", async () => {
	const controller = new AbortController();
	const runner: SessionRunner = async function* () {
		controller.abort();
		yield { type: "result" };
	};
	const seen: MessageChunk[] = [];
	await expect(
		(async () => {
			for await (const c of createProvider(runner).sendQuery(
				"",
				"/tmp",
				undefined,
				{ model: "a/b", abortSignal: controller.signal },
			))
				seen.push(c);
		})(),
	).rejects.toThrow();
	expect(seen).toEqual([]);
});

test("a session cleanup failure retains the already reported native session and usage", async () => {
	const runner: SessionRunner = async function* () {
		yield {
			type: "result",
			sessionId: "native",
			cost: 0.3,
			tokens: { input: 10, output: 4 },
		};
		throw new Error("service shutdown failed");
	};
	const chunks = await collect(runner, { model: "custom/id" });
	expect(chunks).toMatchObject([
		{
			type: "result",
			isError: true,
			sessionId: "native",
			cost: 0.3,
			tokens: { input: 10, output: 4 },
			failure: { evidence: "service shutdown failed" },
		},
		{ type: "settled" },
	]);
});

test("an interrupted sibling's last measured step contributes to the failed node", async () => {
	const listening = Promise.withResolvers<void>();
	const runner: SessionRunner = async function* ({ agent, options }) {
		if (agent!.key === "primary") {
			await listening.promise;
			yield {
				type: "result",
				isError: true,
				cost: 0.1,
				failure: { class: "auth", evidence: "rejected" },
			};
			return;
		}
		const signal = options.abortSignal!;
		const aborted = new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		listening.resolve();
		await aborted;
		yield {
			type: "result",
			cost: 0.2,
			tokens: { input: 7, output: 3, total: 10 },
			stopReason: "cancelled",
		};
		signal.throwIfAborted();
	};
	const chunks = await collect(runner, {
		model: "custom/id",
		nodeConfig: { nodeId: "n", agents: { primary: agent(), sibling: agent() } },
	});
	const result = chunks.find((c) => c.type === "result");
	expect(result?.cost).toBeCloseTo(0.3);
	expect(result?.tokens).toEqual({ input: 7, output: 3 });
	expect(result?.failure?.class).toBe("auth");
});

test("multi-agent failure retains a tool outcome already in flight and closes unreported outcomes", async () => {
	const announced = Promise.withResolvers<void>();
	const runner: SessionRunner = async function* ({ agent, options }) {
		if (agent!.key === "truncated") {
			yield { type: "tool_call", name: "read", toolCallId: "never-confirmed" };
			await announced.promise;
			return;
		}
		const signal = options.abortSignal!;
		const stopping = new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		yield { type: "tool_call", name: "read", toolCallId: "confirmed" };
		announced.resolve();
		await stopping;
		yield {
			type: "tool_call_update",
			toolCallId: "confirmed",
			status: "completed",
			output: "observed result",
		};
		yield { type: "result", cost: 0.2 };
	};
	const chunks = await collect(runner, {
		model: "local/model",
		nodeConfig: {
			nodeId: "n",
			agents: { truncated: agent(), sibling: agent() },
		},
	});
	const updates = chunks.filter((c) => c.type === "tool_call_update");
	expect(updates).toHaveLength(2);
	expect(updates).toContainEqual({
		type: "tool_call_update",
		toolCallId: "sibling:confirmed",
		status: "completed",
		output: "observed result",
	});
	expect(updates).toContainEqual({
		type: "tool_call_update",
		toolCallId: "truncated:never-confirmed",
		status: "cancelled",
	});
	expect(chunks.at(-2)).toMatchObject({
		type: "result",
		isError: true,
		cost: 0.2,
		failure: { evidence: "Unexpected end of OpenCode session" },
	});
	expect(chunks.at(-1)).toEqual({ type: "settled" });
});
