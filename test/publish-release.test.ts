import { expect, test } from "bun:test";
import {
	chmod,
	mkdir,
	mkdtemp,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const fakeGh = join(import.meta.dirname, "fixtures", "fake-gh.sh");

interface Scenario {
	releaseExists: boolean;
	draft: boolean;
	remote: Record<string, string>;
	local: Record<string, string>;
	lookupFails?: boolean;
	draftQueryFails?: boolean;
	draftValue?: string;
	localDirs?: string[];
	localLinks?: Record<string, string>;
	uploadFails?: boolean;
	assetsFailAt?: number;
	draftType?: "boolean" | "string";
	releasePages?: unknown[];
}

function uploads(log: string) {
	return log.split("\n").filter((line) => line.startsWith("upload "));
}

function mutations(log: string) {
	return log
		.split("\n")
		.filter((line) => /^release (create|upload|edit)\b/.test(line));
}

async function run(scenario: Scenario) {
	const root = await mkdtemp(join(tmpdir(), "publish-release-"));
	try {
		const state = join(root, "state");
		const bin = join(root, "bin");
		const release = join(root, "release");
		await Promise.all([
			mkdir(join(state, "assets"), { recursive: true }),
			mkdir(bin),
			mkdir(release),
		]);
		const gh = join(bin, "gh");
		await writeFile(gh, await Bun.file(fakeGh).text());
		await chmod(gh, 0o755);
		if (scenario.releaseExists) await writeFile(join(state, "release"), "");
		await writeFile(
			join(state, "draft"),
			`${scenario.draftValue ?? (scenario.draft ? "true" : "false")}\n`,
		);
		if (scenario.lookupFails) await writeFile(join(state, "lookup.fail"), "");
		if (scenario.draftQueryFails)
			await writeFile(join(state, "draft.fail"), "");
		if (scenario.uploadFails) await writeFile(join(state, "upload.fail"), "");
		if (scenario.assetsFailAt !== undefined)
			await writeFile(
				join(state, "assets.fail-at"),
				`${scenario.assetsFailAt}\n`,
			);
		// gh api --paginate --slurp wraps each REST response in an outer array.
		// https://cli.github.com/manual/gh_api
		// https://docs.github.com/en/rest/releases/releases#list-releases
		const releaseRecord = { id: 42, tag_name: "v1.0.0", draft: scenario.draft };
		await writeFile(
			join(state, "pages.json"),
			JSON.stringify(
				scenario.releasePages ?? [
					scenario.releaseExists ? [releaseRecord] : [],
				],
			),
		);
		if (scenario.draftType)
			await writeFile(join(state, "draft-type"), `${scenario.draftType}\n`);
		const names = Object.keys(scenario.remote);
		await writeFile(
			join(state, "assets.list"),
			names.length ? `${names.join("\n")}\n` : "",
		);
		for (const [name, content] of Object.entries(scenario.remote))
			await writeFile(join(state, "assets", name), content);
		for (const [name, content] of Object.entries(scenario.local))
			await writeFile(join(release, name), content);
		for (const name of scenario.localDirs ?? [])
			await mkdir(join(release, name), { recursive: true });
		for (const [name, target] of Object.entries(scenario.localLinks ?? {}))
			await symlink(target, join(release, name));

		const proc = Bun.spawn(
			["sh", "scripts/publish-release.sh", "v1.0.0", release],
			{
				cwd: repoRoot,
				env: {
					...process.env,
					GH_BIN: gh,
					GH_TOKEN: "test",
					FAKE_GH_STATE: state,
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		const log = await Bun.file(join(state, "log"))
			.text()
			.catch(() => "");
		const assets = await Bun.file(join(state, "assets.list"))
			.text()
			.catch(() => "");
		const draft = (
			await Bun.file(join(state, "draft"))
				.text()
				.catch(() => "")
		).trim();
		const contents: Record<string, string> = {};
		for (const name of assets.split("\n").filter(Boolean))
			contents[name] = await Bun.file(join(state, "assets", name))
				.text()
				.catch(() => "");
		return { stdout, stderr, exitCode, log, assets, draft, contents };
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("creates a new release with every asset", async () => {
	const result = await run({
		releaseExists: false,
		draft: false,
		remote: {},
		local: { binary: "linux", "checksums.txt": "hash linux" },
	});
	expect(result.exitCode).toBe(0);
	expect(result.log).toContain("create v1.0.0");
	expect(result.assets).toContain("binary");
	expect(result.assets).toContain("checksums.txt");
});

test("publishes a completed draft", async () => {
	const result = await run({
		releaseExists: true,
		draft: true,
		remote: { "checksums.txt": "stale" },
		local: { binary: "linux", "checksums.txt": "hash linux" },
	});
	expect(result.exitCode).toBe(0);
	expect(result.log).not.toContain("create v1.0.0");
	expect(result.log).toContain("release upload v1.0.0");
	expect(result.log).toContain("release edit v1.0.0 --draft=false");
	expect(uploads(result.log)).toEqual([
		"upload binary",
		"upload checksums.txt",
	]);
});

test("leaves a matching published release unchanged", async () => {
	const assets = { binary: "linux", "checksums.txt": "hash linux" };
	const result = await run({
		releaseExists: true,
		draft: false,
		remote: { ...assets },
		local: { ...assets },
	});
	expect(result.exitCode).toBe(0);
	expect(result.log).toContain("release download");
	expect(uploads(result.log)).toEqual([]);
});

test("does not upload a missing binary when checksums differ", async () => {
	const result = await run({
		releaseExists: true,
		draft: false,
		remote: { "checksums.txt": "stale" },
		local: { binary: "linux", "checksums.txt": "hash linux" },
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("refusing to publish partial changes");
	expect(uploads(result.log)).toEqual([]);
	expect(result.assets).not.toContain("binary");
});

test("uploads only the missing assets when existing ones match", async () => {
	const result = await run({
		releaseExists: true,
		draft: false,
		remote: { binary: "linux" },
		local: { binary: "linux", "checksums.txt": "hash linux" },
	});
	expect(result.exitCode).toBe(0);
	expect(uploads(result.log)).toEqual(["upload checksums.txt"]);
	expect(result.assets).toContain("binary");
	expect(result.assets).toContain("checksums.txt");
});

test("refuses to replace a differing published binary", async () => {
	const result = await run({
		releaseExists: true,
		draft: false,
		remote: { binary: "old", "checksums.txt": "stale" },
		local: { binary: "linux", "checksums.txt": "hash linux" },
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("refusing to publish partial changes");
	expect(uploads(result.log)).toEqual([]);
});

test("fails instead of creating when the release lookup fails", async () => {
	const result = await run({
		releaseExists: false,
		draft: false,
		remote: {},
		local: { binary: "linux" },
		lookupFails: true,
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("cannot list releases");
	expect(mutations(result.log)).toEqual([]);
	expect(result.log).not.toContain("create v1.0.0");
});

test("fails instead of publishing when the draft state cannot be read", async () => {
	const result = await run({
		releaseExists: true,
		draft: true,
		remote: { binary: "linux" },
		local: { binary: "linux" },
		draftQueryFails: true,
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("cannot determine whether v1.0.0 is a draft");
	expect(mutations(result.log)).toEqual([]);
	expect(result.draft).toBe("true");
});

test("fails when the draft flag is a JSON string", async () => {
	const result = await run({
		releaseExists: true,
		draft: true,
		draftValue: "false",
		draftType: "string",
		remote: { binary: "linux" },
		local: { binary: "linux" },
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("cannot determine whether v1.0.0 is a draft");
	expect(mutations(result.log)).toEqual([]);
	expect(result.draft).toBe("false");
});

test("publishes an existing draft without creating a release", async () => {
	const result = await run({
		releaseExists: true,
		draft: true,
		remote: { binary: "linux" },
		local: { binary: "linux" },
	});
	expect(result.exitCode).toBe(0);
	expect(result.log).not.toContain("create v1.0.0");
	expect(result.log).toContain("release edit v1.0.0 --draft=false");
	expect(result.draft).toBe("false");
});

test("rejects a broken symlink before any release operation", async () => {
	const result = await run({
		releaseExists: true,
		draft: true,
		remote: {},
		local: { binary: "linux" },
		localLinks: { dangling: "/nonexistent/target" },
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("unexpected entry");
	expect(result.stderr).toContain("dangling");
	expect(result.log).toBe("");
});

test("refuses to publish a draft with an asset this build does not produce", async () => {
	const result = await run({
		releaseExists: true,
		draft: true,
		remote: {
			binary: "linux",
			"checksums.txt": "stale",
			"obsolete-platform": "old",
		},
		local: { binary: "linux", "checksums.txt": "hash linux" },
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("obsolete-platform");
	expect(mutations(result.log)).toEqual([]);
	expect(result.draft).toBe("true");
});

test("completes a partial draft and verifies the inventory", async () => {
	const result = await run({
		releaseExists: true,
		draft: true,
		remote: { "checksums.txt": "stale" },
		local: { binary: "linux", "checksums.txt": "hash linux" },
	});
	expect(result.exitCode).toBe(0);
	expect(uploads(result.log)).toEqual([
		"upload binary",
		"upload checksums.txt",
	]);
	expect(result.assets.trim().split("\n").sort()).toEqual([
		"binary",
		"checksums.txt",
	]);
	expect(result.log).toContain("release edit v1.0.0 --draft=false");
	expect(result.draft).toBe("false");
});

test("leaves the draft private when an upload fails", async () => {
	const result = await run({
		releaseExists: true,
		draft: true,
		remote: {},
		local: { binary: "linux" },
		uploadFails: true,
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("failed to upload binary");
	expect(result.log).not.toContain("release edit v1.0.0 --draft=false");
	expect(result.draft).toBe("true");
});

test("leaves the draft private when the final inventory cannot be read", async () => {
	const result = await run({
		releaseExists: true,
		draft: true,
		remote: {},
		local: { binary: "linux" },
		assetsFailAt: 2,
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("cannot verify the assets on draft v1.0.0");
	expect(result.log).not.toContain("release edit v1.0.0 --draft=false");
	expect(result.draft).toBe("true");
});

test("rejects a release directory that contains a non-file entry", async () => {
	const result = await run({
		releaseExists: true,
		draft: true,
		remote: {},
		local: { binary: "linux" },
		localDirs: ["nested"],
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("unexpected entry");
	expect(result.stderr).toContain("nested");
	expect(mutations(result.log)).toEqual([]);
});

test("refuses to publish when two releases share the tag", async () => {
	const result = await run({
		releaseExists: true,
		draft: false,
		remote: { binary: "published", "checksums.txt": "old" },
		local: { binary: "new", "checksums.txt": "new" },
		releasePages: [
			[{ id: 42, tag_name: "v1.0.0", draft: false }],
			[{ id: 43, tag_name: "v1.0.0", draft: true }],
		],
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("multiple releases share tag v1.0.0");
	expect(result.stderr).toContain("42");
	expect(result.stderr).toContain("43");
	expect(mutations(result.log)).toEqual([]);
	expect(result.contents.binary).toBe("published");
});

for (const [label, id] of [
	["null", null],
	["missing", undefined],
	["numeric string", "42"],
	["boolean", true],
	["zero", 0],
	["negative", -3],
	["fractional", 3.5],
	["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
] as const) {
	test(`rejects invalid release ID (${label})`, async () => {
		const result = await run({
			releaseExists: true,
			draft: true,
			releasePages: [[{ id, tag_name: "v1.0.0", draft: true }]],
			remote: { binary: "linux" },
			local: { binary: "linux" },
		});
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("no usable ID");
		expect(mutations(result.log)).toEqual([]);
		expect(result.log).not.toContain("create v1.0.0");
		expect(result.draft).toBe("true");
	});
}

test("creates only when the requested tag is absent across all pages", async () => {
	const result = await run({
		releaseExists: false,
		draft: false,
		remote: {},
		local: { binary: "linux" },
		releasePages: [[{ id: 41, tag_name: "v0.9.0", draft: true }]],
	});
	expect(result.exitCode).toBe(0);
	expect(mutations(result.log)).toHaveLength(1);
	expect(result.log).toContain("--verify-tag");
	expect(result.contents.binary).toBe("linux");
});

test("reads the matching ID from a later page before retrying", async () => {
	const result = await run({
		releaseExists: true,
		draft: false,
		remote: { binary: "linux" },
		local: { binary: "linux" },
		releasePages: [
			[{ id: 41, tag_name: "v0.9.0", draft: true }],
			[{ id: 55, tag_name: "v1.0.0", draft: false }],
		],
	});
	expect(result.exitCode).toBe(0);
	expect(result.log).toContain("releases/55");
	expect(mutations(result.log)).toEqual([]);
});

for (const releasePages of [
	[],
	[null],
	[{}],
	[[{ id: 42, tag_name: false }]],
]) {
	test(`rejects malformed release pages ${JSON.stringify(releasePages)}`, async () => {
		const result = await run({
			releaseExists: false,
			draft: false,
			remote: {},
			local: { binary: "linux" },
			releasePages,
		});
		expect(result.exitCode).toBe(1);
		expect(mutations(result.log)).toEqual([]);
	});
}

const invalidEntries: [string, Partial<Scenario>][] = [
	["hidden file", { local: { ".secret": "private" } }],
	["hidden directory", { localDirs: ["..hidden"] }],
	["hidden broken symlink", { localLinks: { ".bad": "missing" } }],
	["symlink to a regular file", { localLinks: { link: "binary" } }],
	["line break", { local: { "bad\nname": "invalid" } }],
	["CLI asset label", { local: { "bad#name": "invalid" } }],
	["glob pattern", { local: { "bad*name": "invalid" } }],
];
for (const [label, entries] of invalidEntries) {
	test(`rejects ${label} before looking up the release`, async () => {
		const result = await run({
			releaseExists: false,
			draft: false,
			remote: {},
			...entries,
			local: { binary: "linux", ...entries.local },
		});
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("unexpected entry");
		expect(result.log).toBe("");
	});
}

for (const draft of [false, true]) {
	test(`inventory failure stops all mutations (draft=${draft})`, async () => {
		const result = await run({
			releaseExists: true,
			draft,
			remote: {},
			local: { binary: "linux" },
			assetsFailAt: 1,
		});
		expect(result.exitCode).toBe(1);
		expect(mutations(result.log)).toEqual([]);
	});
}
