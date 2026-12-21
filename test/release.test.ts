import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../archon-plugin.json";
import { assertSupportedArchon, checksumForAsset } from "../scripts/release";

test("release checksums cover exactly the build matrix and never overwrite a staged file", async () => {
	const workflow = Bun.YAML.parse(
		await Bun.file(
			join(import.meta.dirname, "../.github/workflows/release.yml"),
		).text(),
	) as {
		jobs: {
			build: { strategy: { matrix: { include: { asset: string }[] } } };
			publish: { steps: { name?: string; run: string }[] };
		};
	};
	const assets = workflow.jobs.build.strategy.matrix.include
		.map(({ asset }) => `${manifest.executable}-${asset}`)
		.sort();
	const script = workflow.jobs.publish.steps.find(
		(step) => step.name === "Generate checksums",
	)!.run;
	for (const scenario of ["missing", "extra", "link", "checksums", "valid"]) {
		const cwd = await mkdtemp(join(tmpdir(), "release-stage-"));
		try {
			for (const [index, asset] of assets.entries()) {
				if (index === 0 && scenario === "missing") continue;
				if (index === 0 && scenario === "link")
					await symlink(assets[1], join(cwd, asset));
				else await writeFile(join(cwd, asset), "binary");
			}
			if (scenario === "extra") await writeFile(join(cwd, ".extra"), "other");
			if (scenario === "checksums")
				await symlink(assets[0], join(cwd, "checksums.txt"));
			// The stub records exactly which filenames the real workflow would hash.
			const run = Bun.spawnSync(
				["bash", "-c", `sha256sum() { printf '%s\\n' "$@"; }\n${script}`],
				{ cwd },
			);
			expect(run.exitCode === 0).toBe(scenario === "valid");
			if (scenario === "valid")
				expect(run.stdout.toString().trim().split("\n").sort()).toEqual(assets);
			else if (scenario === "checksums")
				expect(await Bun.file(join(cwd, assets[0])).text()).toBe("binary");
			else
				expect(await Bun.file(join(cwd, "checksums.txt")).exists()).toBe(false);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	}
});

test("local checksum lookup accepts SHA-256 text and binary entries", () => {
	const digest = "a".repeat(64);
	const other = `${"b".repeat(64)}  another-asset\n`;
	for (const separator of ["  ", " *", " ", "\t"]) {
		expect(
			checksumForAsset(
				`${other}${digest}${separator}provider.exe\r\n`,
				"provider.exe",
			),
		).toBe(digest);
	}
	expect(() => checksumForAsset(other, "provider.exe")).toThrow("provider.exe");
	expect(() => checksumForAsset("abcd  provider.exe", "provider.exe")).toThrow(
		"provider.exe",
	);
});

test("the local installer rejects a checkout outside the provider compatibility range", () => {
	const range = manifest.compatibility.archon;
	for (const version of ["0.20.0", "0.20.1", "0.20.2"])
		assertSupportedArchon(version, range);
	for (const version of [
		"0.17.1",
		"0.18.0",
		"0.19.0",
		"0.19.1",
		"0.20.0-beta.1",
		"0.21.0",
		"1.0.0",
	]) {
		expect(() => assertSupportedArchon(version, range)).toThrow(
			"compatibility range",
		);
	}
	for (const version of [
		"0.18.0 junk",
		"0.18.0.0",
		"v0.18.0",
		"0.18",
		" 0.18.0 ",
	]) {
		expect(() => assertSupportedArchon(version, range)).toThrow(
			"not a valid semantic version",
		);
	}
	for (const version of ["", "   ", undefined]) {
		expect(() => assertSupportedArchon(version, range)).toThrow("no version");
	}
});
