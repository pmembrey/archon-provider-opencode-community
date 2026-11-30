import { expect, test } from "bun:test";
import { assertSupportedArchon, checksumForAsset } from "../scripts/release";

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
	assertSupportedArchon("0.17.1", ">=0.17.1");
	assertSupportedArchon("0.18.0", ">=0.17.1");
	assertSupportedArchon("1.0.0", ">=0.17.1");
	for (const version of ["0.17.0", "0.16.9", "1.0.0-beta.1"]) {
		expect(() => assertSupportedArchon(version, ">=0.17.1")).toThrow(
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
		expect(() => assertSupportedArchon(version, ">=0.17.1")).toThrow(
			"not a valid semantic version",
		);
	}
	for (const version of ["", "   ", undefined]) {
		expect(() => assertSupportedArchon(version, ">=0.17.1")).toThrow(
			"no version",
		);
	}
});
