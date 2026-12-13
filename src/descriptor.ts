import { EFFORT_LADDER } from "@archon/provider-contract/effort";
import {
	PROVIDER_PLUGIN_PROTOCOL,
	type ProviderPluginDescriptor,
} from "@archon/provider-contract/plugin";
import manifest from "../archon-plugin.json";
import pkg from "../package.json";
import { modelRefPattern } from "./model";

const configSchema = {
	type: "object",
	properties: {
		modelReasoningEffort: { type: "string", enum: [...EFFORT_LADDER] },
		model: {
			type: "string",
			pattern: modelRefPattern.source,
			"x-archon-normalize": "slash-separated",
		},
	},
	additionalProperties: false,
};
export const descriptor = {
	id: manifest.name,
	displayName: "OpenCode (community)",
	version: pkg.version,
	protocol: PROVIDER_PLUGIN_PROTOCOL,
	credentials: { kind: "static", specs: [] },
	configSchema,
	capabilities: {
		backgroundWork: "unobserved",
		sessionResume: true,
		sessionFork: true,
		turnMessages: true,
		mcp: true,
		hooks: false,
		skills: true,
		plugins: false,
		agents: true,
		toolRestrictions: true,
		structuredOutput: "enforced",
		requiresAllPropertiesRequired: true,
		envInjection: false,
		costControl: false,
		costReporting: true,
		tokenReporting: true,
		stopReasonReporting: true,
		turnCountReporting: false,
		resolvedModelReporting: true,
		effortControl: true,
		fallbackModel: false,
		sandbox: false,
		settingSources: false,
		nativeTools: true,
		containerExec: false,
	},
} satisfies ProviderPluginDescriptor;
