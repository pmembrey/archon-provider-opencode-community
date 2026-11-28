import {
	PROVIDER_PLUGIN_PROTOCOL,
	type ProviderPluginDescriptor,
} from "@archon/provider-contract/plugin";
import manifest from "../archon-plugin.json";
import pkg from "../package.json";

const configSchema = {
	type: "object",
	properties: {
		model: {
			type: "string",
			pattern: "^\\s*[^/\\s][^/]*/\\s*\\S.*$",
			"x-archon-normalize": "slash-separated",
		},
	},
	additionalProperties: false,
};
export const descriptor = {
	id: manifest.executable.slice("archon-provider-".length),
	displayName: "OpenCode (community)",
	version: pkg.version,
	protocol: PROVIDER_PLUGIN_PROTOCOL,
	credentials: { kind: "static", specs: [] },
	configSchema,
	capabilities: {
		backgroundWork: "unobserved",
		sessionResume: true,
		mcp: false,
		hooks: false,
		skills: false,
		plugins: false,
		agents: true,
		toolRestrictions: false,
		structuredOutput: "enforced",
		requiresAllPropertiesRequired: false,
		envInjection: false,
		costControl: false,
		costReporting: true,
		tokenReporting: true,
		stopReasonReporting: true,
		turnCountReporting: false,
		resolvedModelReporting: true,
		effortControl: false,
		fallbackModel: false,
		sandbox: false,
		settingSources: false,
		nativeTools: false,
		containerExec: false,
	},
} satisfies ProviderPluginDescriptor;
