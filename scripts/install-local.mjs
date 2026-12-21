// Install a local build through the target Archon checkout's own installer.
import { execFileSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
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
	{ providerManifestSchema, pluginExecutableFile, pluginReleaseAsset },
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
const executable = pluginExecutableFile(manifest, process.platform);
const dir = getPluginsPath();
await withPluginMutationLock(dir, async () => {
	const { receipts, broken } = await scanReceipts(dir);
	const previous = receipts.find((entry) => entry.id === ref.id);
	if (broken.length) {
		// Archon parses an older protocol separately from valid installations.
		// Only repair our own single executable when its ownership is verifiable.
		// https://github.com/coleam00/Archon/blob/ab9e3062a45bc5dc77533fbad55538b1cc0ed251/packages/plugin-manifest/src/store.ts
		const old = broken[0].incompatibleProviderReceipt;
		if (
			previous ||
			broken.length !== 1 ||
			old?.id !== ref.id ||
			old.descriptor.protocol !== 6 ||
			old.descriptor.id !== manifest.name ||
			old.manifest.name !== manifest.name ||
			old.manifest.executable !== manifest.executable ||
			old.manifest.companions?.length ||
			old.files.length !== 1 ||
			old.files[0].path !== executable
		)
			throw new Error(
				"Archon found broken plugin receipts. Run archon plugin list for details.",
			);
		const path = join(dir, executable);
		const installed = await lstat(path).catch((error) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (
			installed &&
			(!installed.isFile() ||
				new Bun.CryptoHasher("sha256")
					.update(await readFile(path))
					.digest("hex") !== old.files[0].sha256)
		)
			throw new Error(
				"The installed OpenCode provider does not match its protocol 6 receipt.",
			);
	}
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
			return [
				{
					path: executable,
					bytes: await readFile(join(repo, "dist", asset)),
					sha256,
					label: asset,
					digestSource: "local build checksums.txt",
				},
			];
		},
	);
});
