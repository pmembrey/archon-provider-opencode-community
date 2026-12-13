import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STRUCTURED_TOOL } from "../src/constants";
import { compileOutputSchema } from "../src/events";
import { openToolBridge } from "../src/native-tools";

test("the tool socket requires its owner, token, a fresh invocation and exact flat input", async () => {
	const dir = await mkdtemp(join(tmpdir(), "archon-bridge-"));
	const abort = new AbortController();
	const calls: string[] = [];
	const bridge = openToolBridge(
		dir,
		[
			{
				name: "check",
				description: "test",
				inputSchema: {
					properties: { enabled: { kind: "boolean" } },
					required: ["enabled"],
				},
				handler: async (_, call) => {
					calls.push(call?.providerCallId ?? "");
					return "ok";
				},
			},
		],
		abort.signal,
		"one",
	);
	const { secret, socket } = bridge.settings;
	async function post(patch: object = {}, key: string = secret) {
		const request = {
			sessionID: "owner",
			id: "call",
			messageID: "msg",
			name: "check",
			input: { enabled: false },
			...patch,
		};
		const response = await fetch("http://localhost/", {
			unix: socket,
			method: "POST",
			headers: { authorization: `Bearer ${key}` },
			body: JSON.stringify(request),
		});
		await response.text();
		return response.status;
	}
	try {
		expect(await post()).toBe(403);
		bridge.bindSession("owner");
		expect(() => bridge.bindSession("other")).toThrow();
		expect(await post({}, "invalid")).toBe(403);
		expect(await post({ sessionID: "child" })).toBe(403);
		expect(await post({ id: "bad", input: { enabled: "false" } })).toBe(400);
		expect(
			await post({ id: "extra", input: { enabled: true, extra: 1 } }),
		).toBe(400);
		expect(await post({ id: "missing", name: "unknown" })).toBe(404);
		expect(await post()).toBe(200);
		expect(await post()).toBe(409);
		expect(await post({ messageID: "second" })).toBe(200);
		abort.abort();
		expect(await post({ id: "last" })).toBe(403);
		expect(calls).toEqual(["one:call", "one:second:call"]);
	} finally {
		await bridge.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("result validation feedback belongs to one authenticated session, message and call", async () => {
	const dir = await mkdtemp(join(tmpdir(), "archon-bridge-"));
	const bridge = openToolBridge(
		dir,
		[],
		undefined,
		undefined,
		compileOutputSchema({ type: "object", required: ["complete"] }),
	);
	const { socket, secret } = bridge.settings;
	const feedback = bridge.bindSession("owner");
	async function reject(sessionID: string, messageID: string) {
		const res = await fetch("http://localhost/", {
			unix: socket,
			method: "POST",
			headers: { authorization: `Bearer ${secret}` },
			body: JSON.stringify({
				name: STRUCTURED_TOOL,
				sessionID,
				messageID,
				id: "call",
				input: {},
			}),
		});
		await res.text();
		return res.status;
	}
	try {
		expect(await reject("child", "step")).toBe(403);
		expect(feedback("step", "call")).toBeUndefined();
		expect(await reject("owner", "step")).toBe(200);
		expect(feedback("step", "call")).toContain("complete");
		expect(feedback("step", "different")).toBeUndefined();
		expect(feedback("other", "call")).toBeUndefined();
		expect(await reject("owner", "step")).toBe(409);
		expect(feedback("step", "call")).toContain("complete");
		expect(await reject("owner", "next")).toBe(200);
		expect(feedback("step", "call")).toContain("complete");
		expect(feedback("next", "call")).toContain("complete");
	} finally {
		await bridge.close();
		await rm(dir, { recursive: true, force: true });
	}
});
