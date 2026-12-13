import { join } from "node:path";
import {
	type NativeTool,
	nativeToolInputParser,
} from "@archon/provider-contract";
import {
	PluginRemoteError,
	PROVIDER_PLUGIN_MAX_MESSAGE_BYTES,
} from "@archon/provider-contract/plugin";
import { STRUCTURED_TOOL } from "./constants";

// Only the plugin for this turn knows the private socket and capability. Handlers
// stay in the host and are reached through serveProvider's _archon/tool_call.
export function openToolBridge(
	directory: string,
	tools: NativeTool[],
	signal?: AbortSignal,
	agentKey?: string,
	validate?: (value: unknown) => boolean,
) {
	const handlers = new Map<
		string,
		{
			handler: NativeTool["handler"];
			parser: ReturnType<typeof nativeToolInputParser>;
		}
	>();
	const definitions = tools.map((tool) => {
		if (
			!/^[a-zA-Z0-9_-]+$/.test(tool.name) ||
			handlers.has(tool.name) ||
			tool.name === STRUCTURED_TOOL
		)
			throw Error("Invalid, duplicate or reserved Archon tool name.");
		const parser = nativeToolInputParser(tool.inputSchema);
		handlers.set(tool.name, { parser, handler: tool.handler });
		const input =
			"jsonSchema" in tool.inputSchema
				? tool.inputSchema.jsonSchema
				: parser.toJSONSchema({ target: "draft-7" });
		return { name: tool.name, description: tool.description, input };
	});
	const socket = join(directory, "tools.sock");
	const secret = crypto.randomUUID();
	let owner: string | undefined;
	const seen = new Set<string>();
	const ids = new Set<string>();
	const server = Bun.serve({
		unix: socket,
		maxRequestBodySize: PROVIDER_PLUGIN_MAX_MESSAGE_BYTES,
		async fetch(request, server) {
			server.timeout(request, 0);
			if (
				!owner ||
				signal?.aborted ||
				request.method !== "POST" ||
				request.headers.get("authorization") !== `Bearer ${secret}`
			)
				return new Response(null, { status: 403 });
			const call = await request.json().catch(() => null);
			if (
				!owner ||
				signal?.aborted ||
				call?.sessionID !== owner ||
				typeof call.id !== "string" ||
				!call.id ||
				typeof call.messageID !== "string" ||
				!call.messageID
			)
				return new Response(null, { status: 403 });
			const key = JSON.stringify([call.messageID, call.id]);
			if (seen.has(key)) return new Response(null, { status: 409 });
			seen.add(key);
			if (validate && call.name === STRUCTURED_TOOL) {
				try {
					return new Response(validate(call.input) ? "accepted" : "invalid");
				} catch {
					return new Response(null, { status: 500 });
				}
			}
			const tool = handlers.get(call.name);
			if (!tool) return new Response(null, { status: 404 });
			const parsed = tool.parser.safeParse(call.input);
			if (!parsed.success)
				return new Response("Invalid Archon tool arguments", { status: 400 });
			try {
				let id = call.id;
				while (ids.has(id)) id = `${call.messageID}:${id}`;
				ids.add(id);
				const providerCallId = agentKey ? `${agentKey}:${id}` : id;
				return new Response(
					await tool.handler(parsed.data, { providerCallId }),
				);
			} catch (error) {
				// V6 NativeTool handlers throw model-facing messages. Forward only the
				// host handler's RPC error, never parser, socket or native diagnostics.
				if (error instanceof PluginRemoteError && error.code === -32603)
					return new Response(error.message, { status: 422 });
				return new Response(null, { status: 502 });
			}
		},
	});
	return {
		settings: { socket, secret, definitions, checkResult: !!validate },
		bindSession(id: string) {
			if (owner || !id) throw Error("Invalid tool bridge owner");
			owner = id;
		},
		async close() {
			owner = undefined;
			await server.stop(true);
		},
	};
}
