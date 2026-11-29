import { readFile } from "node:fs/promises";
import type { Plugin } from "@opencode/plugin";

// This module is embedded as source and loaded by the operator's OpenCode process.
// Type-only imports keep its private package independent of the installation layout.

export interface TurnSettings {
	token: string;
	tool: string;
	schema?: Record<string, unknown>;
	system?: string;
	agent?: {
		id: string;
		description: string;
		prompt: string;
		enabled: string[];
		disabled: string[];
	};
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// V2 exposes tool definitions in session.context, but only exposes tool choice after
// the driver encodes its request. Inspect the declared tool, independent of backend ID.
export function requireResultTool(body: unknown, name: string) {
	if (record(body) && Array.isArray(body.tools)) {
		const nativeChoice = body.tool_choice;
		const geminiConfig =
			record(body.toolConfig) && body.toolConfig.functionCallingConfig;
		if (
			nativeChoice === "none" ||
			(record(nativeChoice) && nativeChoice.type === "none") ||
			(record(geminiConfig) && geminiConfig.mode === "NONE")
		)
			return body;
		const openAIChoice =
			nativeChoice == null || nativeChoice === "auto"
				? "required"
				: nativeChoice;
		for (const tool of body.tools) {
			if (!record(tool)) continue;
			if (
				record(tool.function) &&
				tool.function.name === name &&
				record(tool.function.parameters)
			) {
				const definition = { ...tool.function, strict: true };
				return {
					...body,
					tools: body.tools.map((t) =>
						t === tool ? { ...tool, function: definition } : t,
					),
					tool_choice: openAIChoice,
				};
			}
			if (
				tool.type === "function" &&
				tool.name === name &&
				record(tool.parameters)
			) {
				return {
					...body,
					tools: body.tools.map((t) =>
						t === tool ? { ...tool, strict: true } : t,
					),
					tool_choice: openAIChoice,
				};
			}
			if (tool.name === name && record(tool.input_schema)) {
				return {
					...body,
					tools: body.tools.map((t) =>
						t === tool ? { ...tool, strict: true } : t,
					),
					tool_choice:
						record(nativeChoice) && nativeChoice.type !== "auto"
							? nativeChoice
							: { ...(record(nativeChoice) ? nativeChoice : {}), type: "any" },
				};
			}
			if (
				Array.isArray(tool.functionDeclarations) &&
				tool.functionDeclarations.some(
					(d) =>
						record(d) &&
						d.name === name &&
						(record(d.parameters) || record(d.parametersJsonSchema)),
				)
			) {
				const config = record(body.toolConfig) ? body.toolConfig : {};
				return {
					...body,
					toolConfig: {
						...config,
						functionCallingConfig: {
							...(record(geminiConfig) ? geminiConfig : {}),
							mode: "ANY",
						},
					},
				};
			}
		}
	}
	throw new Error(
		"OpenCode did not encode the Archon result tool on a supported structured-output transport",
	);
}

export default {
	id: "archon.workflow-turn",
	async setup(ctx) {
		const settings: TurnSettings = JSON.parse(
			await readFile(ctx.options.settings, "utf8"),
		);
		let activeSession: string | undefined;
		let submitted = false;
		let transport: "pending" | "enforced" | "unsupported" = "pending";
		if (settings.agent) {
			const { id, description, prompt, enabled, disabled } = settings.agent;
			// V1 toggles only the named tools. Promote an explicitly enabled V2 tool
			// out of Code Mode without granting permission to execute it.
			await ctx.tool.transform((editor) => {
				for (const name of enabled)
					editor.update(name, (tool) => {
						const { pinned: _pinned, ...options } = tool.options ?? {};
						tool.options = { ...options, codemode: false };
					});
				for (const name of disabled) editor.remove(name);
			});
			await ctx.agent.transform((editor) =>
				editor.update(id, (agent) => {
					agent.description = description;
					agent.system = prompt;
				}),
			);
		}
		await ctx.session.hook("retry", (event) => {
			if (event.sessionID === activeSession) event.decision = { retry: false };
		});
		await ctx.session.hook("prompt", (event) => {
			if (event.metadata?.archonTurn === settings.token)
				activeSession = event.sessionID;
		});
		const schema = settings.schema;
		if (schema) {
			await ctx.tool.transform((editor) =>
				editor.add({
					name: settings.tool,
					description:
						"Submit the final result after completing the requested work. Its arguments must satisfy the supplied JSON Schema.",
					options: { codemode: false },
					input: schema,
					execute: async (_input, context) => {
						if (context.sessionID !== activeSession || submitted)
							throw new Error("Result tool is inactive for this session");
						if (transport !== "enforced") {
							transport = "unsupported";
							throw new Error(
								"OpenCode driver did not use a supported structured-output transport",
							);
						}
						submitted = true;
						return { content: "Result submitted. The work is complete." };
					},
				}),
			);
		}
		await ctx.session.hook("context", (event) => {
			if (event.sessionID !== activeSession) {
				delete event.tools[settings.tool];
				return;
			}
			if (settings.system)
				event.system.push({ type: "text", text: settings.system });
			if (!schema) return;
			if (transport === "unsupported")
				throw new Error(
					"OpenCode driver did not use a supported structured-output transport",
				);
			transport = "pending";
			if (submitted) {
				// V2 starts another model step after a completed tool. No more actions are needed.
				event.tools = {};
				event.system.push({
					type: "text",
					text: "The final result has been submitted. Finish the turn now.",
				});
			} else {
				if (!Object.hasOwn(event.tools, settings.tool))
					throw new Error(
						"OpenCode did not make the required result tool available",
					);
				event.system.push({
					type: "text",
					text: `Use ordinary tools as needed, then call ${settings.tool} exactly once with the final answer.`,
				});
			}
		});
		if (schema) {
			const constrain = (body: unknown) => {
				const constrained = requireResultTool(body, settings.tool);
				// A native no-tools step leaves the request unchanged and cannot submit.
				transport = constrained === body ? "unsupported" : "enforced";
				return constrained;
			};
			await ctx.session.hook("http.request", async (event) => {
				if (
					event.sessionID !== activeSession ||
					event.kind !== "primary" ||
					submitted
				)
					return;
				try {
					const original = event.request;
					const body = constrain(await original.clone().json());
					const headers = new Headers(original.headers);
					headers.delete("content-length");
					event.request = new Request(original, {
						headers,
						body: JSON.stringify(body),
					});
				} catch {
					transport = "unsupported";
					throw new Error(
						"OpenCode needs a supported structured-output transport with a readable JSON HTTP request containing the result tool",
					);
				}
			});
			await ctx.session.hook("experimental.ws.send", (event) => {
				if (
					event.sessionID !== activeSession ||
					event.kind !== "primary" ||
					submitted
				)
					return;
				try {
					event.frame = JSON.stringify(constrain(JSON.parse(event.frame)));
				} catch {
					transport = "unsupported";
					throw new Error(
						"OpenCode needs a supported structured-output transport with a JSON WebSocket frame containing the result tool",
					);
				}
			});
		}
	},
} satisfies Plugin.Plugin;
