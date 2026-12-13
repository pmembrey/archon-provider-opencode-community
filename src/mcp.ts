import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	type CheckedMcpServer,
	parseMcpConfigText,
} from "@archon/provider-contract";
import type { ExperimentalMcpAddInput, OpenCodeClient } from "@opencode/client";

type Server = ExperimentalMcpAddInput["config"];

function invalid(): never {
	throw new Error(
		"Invalid MCP configuration. Use literal, named local commands or remote HTTP servers.",
	);
}

function checkFields(server: CheckedMcpServer, fields: string[]) {
	if (Object.keys(server).some((key) => !fields.includes(key))) invalid();
}

function strings(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.every((item) => typeof item === "string" && !item.includes("\0"))
	);
}

// The native shape is pinned by @opencode/client. Keep Code Mode and implicit
// OAuth out of the workflow so tool selection and credentials stay explicit.
function translate(server: CheckedMcpServer): Server {
	// OpenCode expands these after serializing the overlay. Archon's $VAR
	// references also need explicit handling, never pass them on literally.
	if (
		/\{(?:env|file):|\$(?:\{|[A-Z_])/u.test(JSON.stringify(server)) ||
		(server.codemode !== undefined && server.codemode !== false)
	)
		invalid();
	const { type, command, args, url, headers } = server;
	if (url !== undefined) {
		checkFields(server, ["type", "url", "headers", "oauth", "codemode"]);
		if (
			typeof url !== "string" ||
			(type !== undefined && type !== "remote" && type !== "http") ||
			(server.oauth !== undefined && server.oauth !== false)
		)
			invalid();
		const endpoint = URL.parse(url);
		if (
			!endpoint ||
			!["http:", "https:"].includes(endpoint.protocol) ||
			endpoint.username ||
			endpoint.password ||
			endpoint.hash
		)
			invalid();
		const names = new Set<string>();
		for (const [name, value] of Object.entries(headers ?? {})) {
			const key = name.toLowerCase();
			if (
				!/^[a-z0-9_-]+$/iu.test(name) ||
				names.has(key) ||
				["host", "content-length", "transfer-encoding"].includes(key) ||
				/[\r\n\0]/u.test(value)
			)
				invalid();
			names.add(key);
		}
		return { type: "remote", url, headers, oauth: false, codemode: false };
	}
	checkFields(server, [
		"type",
		"command",
		"args",
		"env",
		"environment",
		"codemode",
	]);
	if (type !== undefined && type !== "local" && type !== "stdio") invalid();
	if (server.environment !== undefined && server.env !== undefined) invalid();
	const environment = server.environment ?? server.env;
	if (
		server.environment === null ||
		(environment !== undefined &&
			(typeof environment !== "object" ||
				Array.isArray(environment) ||
				Object.entries(environment).some(
					([key, value]) =>
						!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) ||
						typeof value !== "string" ||
						value.includes("\0"),
				)))
	)
		invalid();
	if (args !== undefined && (!strings(args) || typeof command !== "string"))
		invalid();
	const argv =
		typeof command === "string" ? [command, ...(args ?? [])] : command;
	if (!strings(argv) || !argv[0]?.trim()) invalid();
	return {
		type: "local",
		command: argv,
		environment: environment as Record<string, string> | undefined,
		codemode: false,
	};
}

export async function readMcp(
	path: string | undefined,
	cwd: string,
): Promise<Record<string, Server>> {
	if (path === undefined) return {};
	let raw: string;
	try {
		raw = await readFile(resolve(cwd, path), "utf8");
	} catch {
		throw new Error("Cannot read the workflow MCP configuration file.");
	}
	const parsed = parseMcpConfigText(raw, "workflow MCP configuration");
	// The contract parser can quote raw configuration or malformed credentials.
	if (!parsed.ok || Object.getPrototypeOf(parsed.servers) !== Object.prototype)
		invalid();
	return Object.fromEntries(
		Object.entries(parsed.servers).map(([name, server]) => {
			if (
				!/^[a-zA-Z0-9_-]+$/u.test(name) ||
				name in Object.prototype ||
				name === "prototype"
			)
				invalid();
			return [name, translate(server)];
		}),
	);
}

export async function verifyMcp(
	client: OpenCodeClient,
	cwd: string,
	names: readonly string[],
	signal?: AbortSignal,
): Promise<void> {
	const expected = new Set(names);
	const deadline = AbortSignal.timeout(5000);
	const ready = signal ? AbortSignal.any([signal, deadline]) : deadline;
	// V2 can publish an empty list during startup. Missing and pending entries
	// may connect. Disabled, failed, needs_auth or extra entries are terminal.
	try {
		for (;;) {
			ready.throwIfAborted();
			const { data } = await client.mcp.list(
				{ location: { directory: cwd } },
				{ signal: ready },
			);
			ready.throwIfAborted();
			if (!Array.isArray(data)) throw new Error();
			const missing = new Set(expected);
			let connected = true;
			for (const server of data) {
				if (!missing.delete(server.name)) throw new Error();
				if (server.status.status === "pending") connected = false;
				else if (server.status.status !== "connected") throw new Error();
			}
			if (!missing.size && connected) return;
			await delay(50, undefined, { signal: ready });
		}
	} catch {
		signal?.throwIfAborted();
		// Native status and transport errors may contain credentials.
		throw new Error(
			"OpenCode could not verify the exact connected MCP server set. Check mcp.use policy and server startup.",
		);
	}
}
