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
					metadata: Record<string, string>;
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
			session: {
				hook: (kind: string, handler: typeof prompt) => {
					if (kind === "prompt") prompt = handler;
					if (kind === "http.request") http = handler as unknown as typeof http;
					if (kind === "experimental.ws.send")
						ws = handler as unknown as typeof ws;
				},
			},
			tool: {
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
		prompt!({ sessionID: "s", metadata: { archonTurn: "once" } });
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
