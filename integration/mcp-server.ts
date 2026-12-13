// Loopback MCP stdio fixture. https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle
export {};

for await (const line of console) {
	const { id, method, params } = JSON.parse(line);
	if (id == null) continue;
	const result =
		method === "initialize"
			? {
					protocolVersion: params.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: "local", version: "1.0.0" },
				}
			: method === "tools/list"
				? {
						tools: [
							{
								name: "check",
								description: "Local check",
								inputSchema: { type: "object", properties: {} },
							},
						],
					}
				: { content: [{ type: "text", text: "checked" }] };
	console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
