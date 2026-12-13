import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
