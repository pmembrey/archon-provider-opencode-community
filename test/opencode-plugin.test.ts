import { expect, test } from "bun:test";
import { requireResultTool } from "../src/opencode-plugin";

const name = "final";
const schema = {
	type: "object",
	properties: { count: { type: "integer" } },
	required: ["count"],
	additionalProperties: false,
};
test("tool-required requests retain ordinary tools and carry the final schema on chat, Responses and Messages transports", () => {
	const chat = {
		tools: [
			{ type: "function", function: { name: "read", parameters: {} } },
			{ type: "function", function: { name, parameters: schema } },
		],
	};
	expect(requireResultTool(chat, name)).toMatchObject({
		tool_choice: "required",
		tools: chat.tools,
	});
	const responses = {
		tools: [{ type: "function", name, parameters: schema }],
		input: [],
	};
	expect(requireResultTool(responses, name)).toMatchObject({
		tool_choice: "required",
		tools: responses.tools,
	});
	const messages = { tools: [{ name, input_schema: schema }], messages: [] };
	expect(requireResultTool(messages, name)).toMatchObject({
		tool_choice: { type: "any" },
		tools: messages.tools,
	});
	const gemini = {
		tools: [{ functionDeclarations: [{ name, parameters: schema }] }],
		contents: [],
	};
	expect(requireResultTool(gemini, name)).toMatchObject({
		toolConfig: { functionCallingConfig: { mode: "ANY" } },
	});
});
test("missing result tool or an unknown structured transport fails closed", () => {
	for (const body of [
		{ tools: [] },
		{ tools: [{ name: "read", input_schema: {} }] },
		{ input: "unrelated" },
	]) {
		expect(() => requireResultTool(body, name)).toThrow(/result tool/i);
	}
});

test("Interactions requires a function call within the driver's allowed tools", () => {
	const url = "https://proxy.example/v1beta/interactions/?alt=sse";
	const tools = [{ type: "function", name, parameters: schema }];
	const body = { input: [], tools };
	expect(requireResultTool(body, name, url)).toEqual({
		...body,
		generation_config: { tool_choice: "any" },
	});
	for (const mode of ["any", "auto", "validated"]) {
		const config = { temperature: 0, tool_choice: mode };
		expect(
			requireResultTool({ ...body, generation_config: config }, name, url),
		).toEqual({
			...body,
			generation_config: { ...config, tool_choice: "any" },
		});
		const allowed = { mode, tools: ["read"] };
		expect(
			requireResultTool(
				{
					...body,
					generation_config: { tool_choice: { allowed_tools: allowed } },
				},
				name,
				url,
			),
		).toEqual({
			...body,
			generation_config: {
				tool_choice: { allowed_tools: { ...allowed, mode: "any" } },
			},
		});
	}
	for (const choice of [
		"none",
		{ allowed_tools: { mode: "none", tools: ["read"] } },
	]) {
		const disabled = { input: [], generation_config: { tool_choice: choice } };
		expect(requireResultTool(disabled, name, url)).toBe(disabled);
	}
});

test("Interactions refuses malformed constraints and a missing result declaration", () => {
	const url = "https://proxy.example/v1beta/interactions";
	const tools = [{ type: "function", name, parameters: schema }];
	for (const body of [
		{ tools, generation_config: null },
		{ tools, generation_config: { tool_choice: false } },
		{ tools, generation_config: { tool_choice: {} } },
		{
			tools,
			generation_config: {
				tool_choice: { allowed_tools: { mode: "sometimes", tools: [name] } },
			},
		},
		{
			tools,
			generation_config: {
				tool_choice: { allowed_tools: { mode: "any", tools: [false] } },
			},
		},
		{ tools: [{ type: "function", name: "read", parameters: schema }] },
		{ tools: [{ type: "function", name, parameters: false }] },
		{ tools: [{ name, input_schema: schema }] },
	])
		expect(() => requireResultTool(body, name, url)).toThrow();
});

test("a final text-only step retains the native agent's step limit", () => {
	const body = {
		tools: [{ type: "function", function: { name, parameters: schema } }],
		tool_choice: "none",
	};
	expect(requireResultTool(body, name)).toEqual(body);
});

test("OpenAI carries strict schema validation on the result function while ordinary tools retain their definitions", () => {
	const ordinary = {
		type: "function",
		function: { name: "read", parameters: {} },
	};
	const chat = requireResultTool(
		{
			tools: [
				ordinary,
				{ type: "function", function: { name, parameters: schema } },
			],
		},
		name,
	);
	expect(chat.tools).toEqual([
		ordinary,
		{ type: "function", function: { name, parameters: schema, strict: true } },
	]);
	const responses = requireResultTool(
		{
			tools: [{ type: "function", name, parameters: schema, strict: false }],
			input: [],
		},
		name,
		"https://proxy.example/v1/responses",
	);
	expect(responses.tools).toEqual([
		{ type: "function", name, parameters: schema, strict: true },
	]);
});

test("a driver that bypasses hooks or disables function calls cannot complete the result tool", async () => {
	const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { default: plugin } = await import("../src/opencode-plugin");
	const dir = await mkdtemp(join(tmpdir(), "oc-driver-"));
	try {
		const file = join(dir, "settings.json");
		await writeFile(
			file,
			JSON.stringify({ token: "once", tool: name, schema }),
		);
		let run:
			| ((input: unknown, context: { sessionID: string }) => Promise<unknown>)
			| undefined;
		let prompt:
			| ((event: {
					sessionID: string;
					messageID: string;
					metadata: Record<string, string>;
			  }) => void)
			| undefined;
		let onContext:
			| ((event: {
					sessionID: string;
					messages: { id: string }[];
					tools: Record<string, unknown>;
					system: { type: string; text: string }[];
			  }) => void)
			| undefined;
		let http:
			| ((event: {
					sessionID: string;
					kind: string;
					request: Request;
			  }) => Promise<void>)
			| undefined;
		let ws:
			| ((event: { sessionID: string; kind: string; frame: string }) => void)
			| undefined;
		const context = {
			options: { settings: file },
			event: {
				subscribe: () => ({
					[Symbol.asyncIterator]: async function* () {},
				}),
			},
			session: {
				hook: (kind: string, handler: typeof prompt) => {
					if (kind === "prompt") prompt = handler;
					if (kind === "context")
						onContext = handler as unknown as typeof onContext;
					if (kind === "http.request") http = handler as unknown as typeof http;
					if (kind === "experimental.ws.send")
						ws = handler as unknown as typeof ws;
				},
			},
			tool: {
				hook: () => {},
				transform: (
					register: (editor: {
						add: (tool: { execute: typeof run }) => void;
					}) => void,
				) =>
					register({
						add: (tool) => {
							run = tool.execute;
						},
					}),
			},
		};
		await plugin.setup(
			context as unknown as Parameters<typeof plugin.setup>[0],
		);
		prompt!({
			sessionID: "s",
			messageID: "m1",
			metadata: { archonTurn: "once" },
		});
		onContext!({
			sessionID: "s",
			messages: [{ id: "m1" }],
			tools: { [name]: {} },
			system: [],
		});
		await expect(run!({ count: 1 }, { sessionID: "s" })).rejects.toThrow(
			/transport/,
		);
		const primary = { sessionID: "s", kind: "primary" };
		const valid = JSON.stringify({ tools: [{ name, input_schema: schema }] });
		const consumed = new Request("http://fixture.invalid", {
			method: "POST",
			body: valid,
		});
		await consumed.text();
		for (const request of [
			new Request("http://fixture.invalid", {
				method: "POST",
				body: "private-request-data",
			}),
			consumed,
		]) {
			ws!({ ...primary, frame: valid });
			await expect(http!({ ...primary, request })).rejects.toThrow(
				/^OpenCode .*structured-output transport.*HTTP request/,
			);
			await expect(run!({}, { sessionID: "s" })).rejects.toThrow(/transport/);
		}
		ws!({ ...primary, frame: valid });
		expect(() => ws!({ ...primary, frame: "private-frame-data" })).toThrow(
			/^OpenCode .*structured-output transport.*WebSocket frame/,
		);
		await expect(run!({}, { sessionID: "s" })).rejects.toThrow(/transport/);
		await http!({
			sessionID: "s",
			kind: "primary",
			request: new Request("http://fixture.invalid", {
				method: "POST",
				body: JSON.stringify({ tools: [], tool_choice: "none" }),
			}),
		});
		await expect(run!({ count: 1 }, { sessionID: "s" })).rejects.toThrow(
			/transport/,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("structured turn state is isolated per session", async () => {
	const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { default: plugin } = await import("../src/opencode-plugin");
	const dir = await mkdtemp(join(tmpdir(), "oc-sessions-"));
	try {
		const file = join(dir, "settings.json");
		await writeFile(
			file,
			JSON.stringify({ token: "once", tool: name, schema }),
		);
		type PromptEvent = {
			sessionID: string;
			messageID: string;
			metadata: Record<string, string>;
		};
		type ContextEvent = {
			sessionID: string;
			messages: { id: string }[];
			tools: Record<string, unknown>;
			system: { type: string; text: string }[];
		};
		type HttpEvent = {
			sessionID: string;
			kind: string;
			request: Request;
		};
		type RetryEvent = { sessionID: string; decision?: { retry: boolean } };
		type Run = (
			input: unknown,
			context: { sessionID: string },
		) => Promise<{ content: string }>;
		let run: Run | undefined;
		const handlers: {
			prompt?: (event: PromptEvent) => void;
			context?: (event: ContextEvent) => void;
			http?: (event: HttpEvent) => Promise<void>;
			retry?: (event: RetryEvent) => void;
			idle?: (event: { sessionID: string }) => void | Promise<void>;
			after?: (event: unknown) => void;
		} = {};
		type LifecycleEvent = {
			type: string;
			data: { sessionID: string; inboxID?: string; item?: unknown };
		};
		const eventQueue: LifecycleEvent[] = [];
		const eventWaiters: ((value: IteratorResult<LifecycleEvent>) => void)[] =
			[];
		const emitEvent = (event: LifecycleEvent) => {
			const waiter = eventWaiters.shift();
			if (waiter) waiter({ done: false, value: event });
			else eventQueue.push(event);
		};
		const eventStream = {
			[Symbol.asyncIterator]: () => ({
				next: () =>
					new Promise<IteratorResult<LifecycleEvent>>((resolve) => {
						const queuedEvent = eventQueue.shift();
						if (queuedEvent) resolve({ done: false, value: queuedEvent });
						else eventWaiters.push(resolve);
					}),
				return: async () => ({ done: true, value: undefined }),
			}),
		};
		const context = {
			options: { settings: file },
			event: { subscribe: () => eventStream },
			session: {
				hook: (kind: string, handler: unknown) => {
					if (kind === "prompt")
						handlers.prompt = handler as (event: PromptEvent) => void;
					if (kind === "context")
						handlers.context = handler as (event: ContextEvent) => void;
					if (kind === "http.request")
						handlers.http = handler as (event: HttpEvent) => Promise<void>;
					if (kind === "retry")
						handlers.retry = handler as (event: RetryEvent) => void;
					if (kind === "experimental.idle")
						handlers.idle = handler as typeof handlers.idle;
				},
			},
			tool: {
				hook: (kind: string, handler: (event: unknown) => void) => {
					if (kind === "execute.after") handlers.after = handler;
				},
				transform: (
					register: (editor: { add: (tool: { execute: Run }) => void }) => void,
				) =>
					register({
						add: (tool) => {
							run = tool.execute;
						},
					}),
			},
		};
		await plugin.setup(
			context as unknown as Parameters<typeof plugin.setup>[0],
		);

		const prompt = (
			sessionID: string,
			messageID: string,
			metadata: Record<string, string> = { archonTurn: "once" },
		) => handlers.prompt!({ sessionID, messageID, metadata });
		const enterContext = (sessionID: string, messageIDs: string[] = []) => {
			const event: ContextEvent = {
				sessionID,
				messages: messageIDs.map((id) => ({ id })),
				tools: { [name]: {}, read: {} },
				system: [],
			};
			handlers.context!(event);
			return event;
		};
		const send = async (sessionID: string) => {
			const event: HttpEvent = {
				sessionID,
				kind: "primary",
				request: new Request("http://fixture.invalid", {
					method: "POST",
					body: JSON.stringify({
						tools: [
							{ type: "function", function: { name, parameters: schema } },
							{ type: "function", function: { name: "read", parameters: {} } },
						],
					}),
				}),
			};
			await handlers.http!(event);
			return JSON.parse(await event.request.text());
		};

		// The real shell tool and notification use the same shellID, even when
		// the report races the successful call. See integration/inbox.test.ts and
		// https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/shell/result.ts
		const shell = (
			sessionID: string,
			shellID: unknown,
			background: unknown = false,
		) =>
			handlers.after!({
				sessionID,
				tool: "shell",
				status: "completed",
				input: { background },
				result: { metadata: { status: "running", shellID } },
			});
		const report = (sessionID: string, shellID: string, source = "shell") =>
			emitEvent({
				type: "session.inbox.enqueued",
				data: {
					sessionID,
					inboxID: shellID,
					item: {
						type: "synthetic",
						payload: { metadata: { source, shellID } },
					},
				},
			});
		const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
		for (const sessionID of ["slow", "fast", "server", "submitted"]) {
			prompt(sessionID, "first");
			enterContext(sessionID, ["first"]);
			await send(sessionID);
		}
		shell("server", "background", true);
		shell("server", "malformed", "false");
		shell("server", 1);
		expect(handlers.idle!({ sessionID: "server" })).toBeUndefined();
		expect(enterContext("server").tools).not.toHaveProperty(name);
		shell("submitted", "job");
		await run!({ count: 1 }, { sessionID: "submitted" });
		expect(handlers.idle!({ sessionID: "submitted" })).toBeUndefined();
		expect(enterContext("submitted").tools).not.toHaveProperty(name);

		shell("slow", "one");
		shell("slow", "two");
		prompt("slow", "steer", { archonTurn: "once", archonSteer: "true" });
		enterContext("slow", ["steer"]);
		await send("slow");
		let resumed = false;
		const waiting = Promise.resolve(handlers.idle!({ sessionID: "slow" })).then(
			() => {
				resumed = true;
			},
		);
		report("fast", "one");
		report("slow", "foreign");
		report("slow", "two", "codemode");
		await flush();
		expect(resumed).toBe(false);

		// Enqueue before the success hook, then deliver before the next idle.
		shell("fast", "one");
		await handlers.idle!({ sessionID: "fast" });
		emitEvent({
			type: "session.inbox.delivered",
			data: { sessionID: "fast", inboxID: "one" },
		});
		await flush();
		expect(enterContext("fast").tools).toHaveProperty(name);
		await send("fast");
		expect(handlers.idle!({ sessionID: "fast" })).toBeUndefined();
		expect(enterContext("fast").tools).not.toHaveProperty(name);

		report("slow", "one");
		await waiting;
		emitEvent({
			type: "session.inbox.delivered",
			data: { sessionID: "slow", inboxID: "one" },
		});
		await flush();
		expect(enterContext("slow").tools).toHaveProperty(name);
		await send("slow");
		const second = handlers.idle!({ sessionID: "slow" });
		expect(second).toBeInstanceOf(Promise);
		emitEvent({
			type: "session.execution.interrupted",
			data: { sessionID: "slow" },
		});
		await second;
		report("slow", "two");
		await flush();
		expect(enterContext("slow").tools).not.toHaveProperty(name);

		// Both tested CLIs fail the execution if the idle hook throws.
		prompt("unchecked", "m");
		enterContext("unchecked", ["m"]);
		expect(() => handlers.idle!({ sessionID: "unchecked" })).toThrow(
			/transport/,
		);
		expect(enterContext("unchecked").tools).not.toHaveProperty(name);
		prompt("checked", "m");
		enterContext("checked", ["m"]);
		await send("checked");
		handlers.idle!({ sessionID: "checked" });
		expect(enterContext("checked").tools).not.toHaveProperty(name);

		prompt("a", "a1");
		enterContext("a", ["a1"]);
		expect((await send("a")).tool_choice).toBe("required");
		prompt("b", "b1");
		enterContext("b", ["b1"]);
		expect((await send("b")).tool_choice).toBe("required");

		const retryA: RetryEvent = { sessionID: "a" };
		handlers.retry!(retryA);
		expect(retryA.decision).toEqual({ retry: false });

		await expect(run!({ count: 1 }, { sessionID: "a" })).resolves.toMatchObject(
			{ content: expect.stringContaining("submitted") },
		);
		await expect(run!({ count: 2 }, { sessionID: "a" })).rejects.toThrow(
			/inactive/,
		);
		await expect(run!({ count: 3 }, { sessionID: "b" })).resolves.toMatchObject(
			{ content: expect.stringContaining("submitted") },
		);

		const finished = enterContext("a");
		expect(finished.tools).toEqual({});
		expect(finished.system.map((part) => part.text)).toContain(
			"The final result has been submitted. Finish the turn now.",
		);
		handlers.idle!({ sessionID: "a" });
		const reopened = enterContext("a");
		expect(reopened.tools).not.toHaveProperty(name);
		expect(reopened.tools).toHaveProperty("read");
		await expect(run!({ count: 4 }, { sessionID: "a" })).rejects.toThrow(
			/inactive/,
		);

		// A queued prompt must not revoke a result that is still in flight.
		prompt("q", "q1");
		enterContext("q", ["q1"]);
		expect((await send("q")).tool_choice).toBe("required");
		prompt("q", "q-follow", {});
		await expect(run!({ count: 5 }, { sessionID: "q" })).resolves.toMatchObject(
			{ content: expect.stringContaining("submitted") },
		);
		const untaggedDelivery = enterContext("q", ["q-follow"]);
		expect(untaggedDelivery.tools).not.toHaveProperty(name);
		expect(untaggedDelivery.tools).toHaveProperty("read");
		await expect(run!({ count: 6 }, { sessionID: "q" })).rejects.toThrow(
			/inactive/,
		);

		prompt("t", "t1");
		enterContext("t", ["t1"]);
		expect((await send("t")).tool_choice).toBe("required");
		await expect(run!({ count: 7 }, { sessionID: "t" })).resolves.toMatchObject(
			{ content: expect.stringContaining("submitted") },
		);
		// A tagged retry delivered while the turn is finishing must not reopen a
		// submitted result: Archon keeps the first answer.
		prompt("t", "t-follow");
		const taggedDelivery = enterContext("t", ["t-follow"]);
		expect(taggedDelivery.tools).toEqual({});
		expect(taggedDelivery.system.map((part) => part.text)).toContain(
			"The final result has been submitted. Finish the turn now.",
		);
		await expect(run!({ count: 8 }, { sessionID: "t" })).rejects.toThrow(
			/inactive/,
		);

		// Steering can deliver several prompts in one request. The last one wins.
		prompt("s", "s-untagged", {});
		prompt("s", "s-tagged");
		const steeredTagged = enterContext("s", ["s-untagged", "s-tagged"]);
		expect(steeredTagged.tools).toHaveProperty(name);
		expect((await send("s")).tool_choice).toBe("required");
		await expect(
			run!({ count: 11 }, { sessionID: "s" }),
		).resolves.toMatchObject({ content: expect.stringContaining("submitted") });

		prompt("v", "v-tagged");
		prompt("v", "v-untagged", {});
		const steeredUntagged = enterContext("v", ["v-tagged", "v-untagged"]);
		expect(steeredUntagged.tools).not.toHaveProperty(name);
		expect(steeredUntagged.tools).toHaveProperty("read");
		await expect(run!({ count: 12 }, { sessionID: "v" })).rejects.toThrow(
			/inactive/,
		);

		// A tagged prompt queued behind an ordinary turn activates only on delivery.
		prompt("o", "o-follow");
		const ordinary = enterContext("o");
		expect(ordinary.tools).not.toHaveProperty(name);
		expect(ordinary.tools).toHaveProperty("read");
		prompt("o", "o-cancel");
		handlers.idle!({ sessionID: "o" });
		const cancelled = enterContext("o", ["o-cancel"]);
		expect(cancelled.tools).not.toHaveProperty(name);
		prompt("o", "o-deliver");
		const delivered = enterContext("o", ["o-deliver"]);
		expect(delivered.tools).toHaveProperty(name);
		expect((await send("o")).tool_choice).toBe("required");
		await expect(
			run!({ count: 13 }, { sessionID: "o" }),
		).resolves.toMatchObject({ content: expect.stringContaining("submitted") });

		const unrelated = enterContext("d");
		expect(unrelated.tools).not.toHaveProperty(name);

		// Terminal events retire the active turn but keep a queued prompt.
		prompt("f", "f1");
		enterContext("f", ["f1"]);
		expect((await send("f")).tool_choice).toBe("required");
		prompt("f", "f-follow");
		emitEvent({ type: "session.execution.failed", data: { sessionID: "f" } });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const afterFailure = enterContext("f", ["f-follow"]);
		expect(afterFailure.tools).toHaveProperty(name);
		expect((await send("f")).tool_choice).toBe("required");
		await expect(
			run!({ count: 10 }, { sessionID: "f" }),
		).resolves.toMatchObject({ content: expect.stringContaining("submitted") });

		prompt("g", "g1");
		enterContext("g", ["g1"]);
		expect((await send("g")).tool_choice).toBe("required");
		emitEvent({
			type: "session.execution.interrupted",
			data: { sessionID: "g" },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		const afterInterrupt = enterContext("g");
		expect(afterInterrupt.tools).not.toHaveProperty(name);
		expect(afterInterrupt.tools).toHaveProperty("read");

		// Cancelled prompts leave the pending map; deleting a session clears both maps.
		prompt("w", "w-cancel", {});
		prompt("w", "w-keep");
		emitEvent({
			type: "session.inbox.cancelled",
			data: { sessionID: "w", inboxID: "w-cancel" },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		const kept = enterContext("w", ["w-keep", "w-cancel"]);
		expect(kept.tools).toHaveProperty(name);
		expect((await send("w")).tool_choice).toBe("required");
		await expect(
			run!({ count: 14 }, { sessionID: "w" }),
		).resolves.toMatchObject({ content: expect.stringContaining("submitted") });

		prompt("x", "x-follow");
		emitEvent({ type: "session.deleted", data: { sessionID: "x" } });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const deleted = enterContext("x", ["x-follow"]);
		expect(deleted.tools).not.toHaveProperty(name);
		expect(deleted.tools).toHaveProperty("read");

		prompt("y", "y1");
		enterContext("y", ["y1"]);
		expect((await send("y")).tool_choice).toBe("required");
		emitEvent({ type: "session.deleted", data: { sessionID: "y" } });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const deletedActive = enterContext("y");
		expect(deletedActive.tools).not.toHaveProperty(name);
		expect(deletedActive.tools).toHaveProperty("read");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("forcing a terminal tool does not widen an operator's narrower tool choice", () => {
	const choice = { type: "function", function: { name: "read" } };
	const chat = {
		tools: [{ type: "function", function: { name, parameters: schema } }],
		tool_choice: choice,
	};
	expect(requireResultTool(chat, name).tool_choice).toEqual(choice);
	const google = {
		tools: [{ functionDeclarations: [{ name, parameters: schema }] }],
		toolConfig: {
			functionCallingConfig: { mode: "AUTO", allowedFunctionNames: ["read"] },
		},
	};
	expect(requireResultTool(google, name)).toMatchObject({
		toolConfig: {
			functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["read"] },
		},
	});
	const disabled = {
		...google,
		toolConfig: { functionCallingConfig: { mode: "NONE" } },
	};
	expect(requireResultTool(disabled, name)).toBe(disabled);
});

test("a compressed primary request is rewritten in its original encoding", async () => {
	const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { gunzipSync, gzipSync } = await import("node:zlib");
	const { default: plugin } = await import("../src/opencode-plugin");
	const dir = await mkdtemp(join(tmpdir(), "oc-compressed-"));
	try {
		const file = join(dir, "settings.json");
		await writeFile(
			file,
			JSON.stringify({ token: "once", tool: name, schema }),
		);
		type Run = (
			input: unknown,
			context: { sessionID: string },
		) => Promise<{ content: string }>;
		type PromptEvent = {
			sessionID: string;
			messageID: string;
			metadata: Record<string, string>;
		};
		type ContextEvent = {
			sessionID: string;
			messages: { id: string }[];
			tools: Record<string, unknown>;
			system: { type: string; text: string }[];
		};
		type HttpEvent = { sessionID: string; kind: string; request: Request };
		let run: Run | undefined;
		const handlers: {
			prompt?: (event: PromptEvent) => void;
			context?: (event: ContextEvent) => void;
			http?: (event: HttpEvent) => Promise<void>;
		} = {};
		const context = {
			options: { settings: file },
			event: {
				subscribe: () => ({
					[Symbol.asyncIterator]: async function* () {},
				}),
			},
			session: {
				hook: (kind: string, handler: unknown) => {
					if (kind === "prompt")
						handlers.prompt = handler as (event: PromptEvent) => void;
					if (kind === "context")
						handlers.context = handler as (event: ContextEvent) => void;
					if (kind === "http.request")
						handlers.http = handler as (event: HttpEvent) => Promise<void>;
				},
			},
			tool: {
				hook: () => {},
				transform: (
					register: (editor: { add: (tool: { execute: Run }) => void }) => void,
				) =>
					register({
						add: (tool) => {
							run = tool.execute;
						},
					}),
			},
		};
		await plugin.setup(
			context as unknown as Parameters<typeof plugin.setup>[0],
		);
		const activate = (sessionID: string, messageID: string) => {
			handlers.prompt!({
				sessionID,
				messageID,
				metadata: { archonTurn: "once" },
			});
			handlers.context!({
				sessionID,
				messages: [{ id: messageID }],
				tools: { [name]: {} },
				system: [],
			});
		};
		activate("s", "m1");
		activate("p", "p1");

		// OpenCode compresses request bodies (by default for opencode.ai endpoints from
		// 2.4) and hands the hook the still-encoded request. A turn payload is large
		// enough that re-sending it uncompressed can exceed an endpoint's body limit.
		const history = "context ".repeat(4096);
		const prompt = {
			model: "opencode/gpt-6.2",
			system: history,
			tools: [{ type: "function", function: { name, parameters: schema } }],
		};
		const plain = JSON.stringify(prompt);
		const encoded = gzipSync(plain);
		expect([...encoded.subarray(0, 2)]).toEqual([0x1f, 0x8b]);
		const compressed: HttpEvent = {
			sessionID: "s",
			kind: "primary",
			request: new Request("http://fixture.invalid", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-encoding": "gzip",
				},
				body: encoded,
			}),
		};
		await handlers.http!(compressed);
		expect(compressed.request.headers.get("content-encoding")).toBe("gzip");
		expect(compressed.request.headers.get("content-length")).toBeNull();
		const rewritten = new Uint8Array(await compressed.request.arrayBuffer());
		expect([...rewritten.subarray(0, 2)]).toEqual([0x1f, 0x8b]);
		expect(rewritten.length).toBeLessThan(plain.length / 2);
		const body = JSON.parse(gunzipSync(rewritten).toString("utf8"));
		expect(body.tool_choice).toBe("required");
		expect(body.model).toBe(prompt.model);
		expect(body.system).toBe(history);
		await expect(run!({ count: 1 }, { sessionID: "s" })).resolves.toMatchObject(
			{ content: expect.stringContaining("submitted") },
		);

		// An unencoded request stays unencoded: the rewrite must not invent a header.
		const uncompressed: HttpEvent = {
			sessionID: "p",
			kind: "primary",
			request: new Request("http://fixture.invalid", {
				method: "POST",
				body: JSON.stringify(prompt),
			}),
		};
		await handlers.http!(uncompressed);
		expect(uncompressed.request.headers.get("content-encoding")).toBeNull();
		expect(await uncompressed.request.json()).toMatchObject({
			tool_choice: "required",
		});

		// An encoding this runtime cannot decode fails closed instead of shipping bytes as JSON.
		activate("t", "t1");
		const opaque: HttpEvent = {
			sessionID: "t",
			kind: "primary",
			request: new Request("http://fixture.invalid", {
				method: "POST",
				headers: { "content-encoding": "compress" },
				body: "private-request-data",
			}),
		};
		await expect(handlers.http!(opaque)).rejects.toThrow(
			/^OpenCode .*structured-output transport.*HTTP request/,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a bridge without a schema preserves same-named native tools", async () => {
	const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { default: plugin } = await import("../src/opencode-plugin");
	const dir = await mkdtemp(join(tmpdir(), "oc-noschema-"));
	try {
		const file = join(dir, "settings.json");
		await writeFile(
			file,
			JSON.stringify({
				token: "once",
				tool: name,
				system: "Scope instructions",
			}),
		);
		type PromptEvent = {
			sessionID: string;
			messageID: string;
			metadata: Record<string, string>;
		};
		type ContextEvent = {
			sessionID: string;
			messages: { id: string }[];
			tools: Record<string, unknown>;
			system: { type: string; text: string }[];
		};
		const handlers: {
			prompt?: (event: PromptEvent) => void;
			context?: (event: ContextEvent) => void;
		} = {};
		let registered = 0;
		const context = {
			options: { settings: file },
			event: {
				subscribe: () => ({
					[Symbol.asyncIterator]: () => ({
						next: () => new Promise<never>(() => {}),
						return: async () => ({ done: true, value: undefined }),
					}),
				}),
			},
			session: {
				hook: (kind: string, handler: unknown) => {
					if (kind === "prompt")
						handlers.prompt = handler as (event: PromptEvent) => void;
					if (kind === "context")
						handlers.context = handler as (event: ContextEvent) => void;
				},
			},
			tool: {
				transform: (register: (editor: { add: () => void }) => void) =>
					register({
						add: () => {
							registered++;
						},
					}),
			},
		};
		await plugin.setup(
			context as unknown as Parameters<typeof plugin.setup>[0],
		);
		expect(registered).toBe(0);

		const enter = (sessionID: string, messageIDs: string[] = []) => {
			const event: ContextEvent = {
				sessionID,
				messages: messageIDs.map((id) => ({ id })),
				tools: { [name]: {}, read: {} },
				system: [],
			};
			handlers.context!(event);
			return event;
		};

		// An ordinary session keeps the same-named native tool.
		expect(enter("ordinary").tools).toEqual({ [name]: {}, read: {} });

		// A tagged Archon turn still receives its configured system instructions.
		handlers.prompt!({
			sessionID: "archon",
			messageID: "m1",
			metadata: { archonTurn: "once" },
		});
		const tagged = enter("archon", ["m1"]);
		expect(tagged.tools).toEqual({ [name]: {}, read: {} });
		expect(tagged.system.map((part) => part.text)).toEqual([
			"Scope instructions",
		]);

		// An untagged delivery deletes the turn, not the supplied tools.
		handlers.prompt!({
			sessionID: "other",
			messageID: "m2",
			metadata: {},
		});
		const untagged = enter("other", ["m2"]);
		expect(untagged.tools).toEqual({ [name]: {}, read: {} });
		expect(untagged.system).toEqual([]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
