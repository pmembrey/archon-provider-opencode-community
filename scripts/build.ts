import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import manifest from "../archon-plugin.json";

const os = process.platform === "win32" ? "windows" : process.platform;
const name = `${manifest.executable}-${os}-${process.arch}${os === "windows" ? ".exe" : ""}`;
const dir = join(import.meta.dirname, "../dist");
await mkdir(dir, { recursive: true });
const path = join(dir, name);
const result = await Bun.build({
	entrypoints: [join(import.meta.dirname, "../src/main.ts")],
	compile: { outfile: path },
	target: "bun",
	minify: true,
	banner:
		"/*!\n" +
		(await Bun.file(
			join(import.meta.dirname, "../vendor/ARCHON-LICENSE"),
		).text()) +
		"*/",
});
if (!result.success)
	throw new AggregateError(result.logs, "Provider build failed");
const digest = new Bun.CryptoHasher("sha256")
	.update(await Bun.file(path).arrayBuffer())
	.digest("hex");
await writeFile(join(dir, "checksums.txt"), `${digest}  ${name}\n`);
console.log(path);
