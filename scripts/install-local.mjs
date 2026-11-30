// Archon 0.17.1 fetches release binaries anonymously. Use its own installer
// directly for a build from a private checkout.
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import raw from "../archon-plugin.json";
import pkg from "../package.json";
import { assertSupportedArchon, checksumForAsset } from "./release.ts";

const repo = resolve(import.meta.dirname, "..");
const checkout = process.argv[2];
if (!checkout) throw new Error("Usage: bun run install:local /path/to/Archon");
const source = resolve(checkout);
const load = (file) => import(pathToFileURL(join(source, file)).href);
const [
	{ installBinaryPlugin },
	{ withPluginMutationLock },
	{ parsePluginRef },
	{ scanReceipts },
	{ providerManifestSchema, pluginReleaseAsset },
	{ getPluginsPath },
] = await Promise.all([
	load("packages/cli/src/commands/plugin-binary.ts"),
	load("packages/cli/src/commands/plugin-mutation-lock.ts"),
	load("packages/cli/src/commands/plugin-source.ts"),
	load("packages/plugin-manifest/src/store.ts"),
	load("packages/plugin-manifest/src/index.ts"),
	load("packages/paths/src/env-loader.ts"),
]);
const manifest = providerManifestSchema.parse(raw);
if (typeof pkg.repository !== "string" || !pkg.repository.startsWith("github:"))
	throw new Error("package.json repository must use github:owner/repo");
const ref = parsePluginRef(pkg.repository.slice("github:".length));
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
	cwd: repo,
	encoding: "utf8",
}).trim();
const { version } = await Bun.file(join(source, "package.json")).json();
assertSupportedArchon(version, manifest.compatibility.archon);
const os = process.platform === "win32" ? "windows" : process.platform;
const asset = pluginReleaseAsset(
	manifest.executable,
	`bun-${os}-${process.arch}`,
);
const dir = getPluginsPath();
await withPluginMutationLock(dir, async () => {
	const { receipts, broken } = await scanReceipts(dir);
	if (broken.length)
		throw new Error(
			"Archon found broken plugin receipts. Run archon plugin list for details.",
		);
	const previous = receipts.find((entry) => entry.id === ref.id);
	if (previous && previous.manifest.kind !== "provider")
		throw new Error("A different plugin kind owns this install ID.");
	await installBinaryPlugin(
		ref,
		{ kind: "provider", manifest, tag: `local-${commit.slice(0, 12)}`, commit },
		receipts,
		broken,
		previous,
		{ pluginsDir: dir, projectDir: repo, archonVersion: version },
		async () => {
			const checksums = await readFile(
				join(repo, "dist", "checksums.txt"),
				"utf8",
			);
			const sha256 = checksumForAsset(checksums, asset);
			return {
				bytes: await readFile(join(repo, "dist", asset)),
				sha256,
				label: asset,
				digestSource: "local build checksums.txt",
			};
		},
	);
});
