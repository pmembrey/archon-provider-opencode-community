import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import manifest from "../archon-plugin.json";
import { providerAssetName } from "../scripts/release";

const archon = process.env.ARCHON_BASELINE_ROOT;

test.skipIf(!archon)(
	"build filenames match the Archon release installer for every target",
	async () => {
		const { pluginReleaseAsset } = await import(
			pathToFileURL(resolve(archon!, "packages/plugin-manifest/src/index.ts"))
				.href
		);
		for (const platform of ["darwin", "linux", "win32"] as const) {
			for (const arch of ["x64", "arm64"] as const) {
				const os = platform === "win32" ? "windows" : platform;
				expect(providerAssetName(platform, arch)).toBe(
					pluginReleaseAsset(manifest.executable, `bun-${os}-${arch}`),
				);
			}
		}
	},
);
