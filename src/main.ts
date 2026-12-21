import { serveProvider } from "@archon/provider-contract/plugin";
import { descriptor } from "./descriptor";
import { createDiagnose } from "./diagnose";
import { createProvider } from "./provider";
import { runSession } from "./runtime";

const diagnose = createDiagnose();

await serveProvider({
	descriptor,
	create: (log) => ({
		...createProvider(runSession, log),
		diagnose,
	}),
});
