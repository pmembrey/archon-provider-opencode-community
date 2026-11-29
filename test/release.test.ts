import { expect, test } from "bun:test";
import { checksumForAsset } from "../scripts/release";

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
