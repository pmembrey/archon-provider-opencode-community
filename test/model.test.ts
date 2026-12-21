import { expect, test } from "bun:test";
import { OpenCode } from "@opencode/client";
import { listChatModels, modelWithEffort, parseModelRef } from "../src/model";

function catalogClient(response: Response) {
	return OpenCode.make({
		baseUrl: "http://fixture.invalid",
		fetch: Object.assign(async () => response, {
			preconnect: fetch.preconnect,
		}),
	});
}

function catalog(response: Response) {
	return listChatModels(
		catalogClient(response),
		"/checkout",
		new AbortController().signal,
	);
}

test("model discovery distinguishes an empty catalog from an invalid service response", async () => {
	expect(await catalog(Response.json({ data: [] }))).toEqual({
		state: "not_connected",
	});
	for (const body of [
		null,
		{},
		{ data: null },
		{ data: [null] },
		{ data: [{ id: "x" }] },
		{ data: [{ providerID: "custom", id: "", name: "" }] },
		{ data: [{ providerID: "", id: "gpt-4", name: "GPT-4" }] },
	]) {
		await expect(catalog(Response.json(body))).rejects.toThrow(
			/^OpenCode returned an invalid model catalog/,
		);
	}
});

test("model discovery describes unreadable responses without including their content", async () => {
	const response = new Response("private-model-data", {
		headers: { "content-type": "application/json" },
	});
	await expect(catalog(response)).rejects.toThrow(
		/^OpenCode could not read the model catalog \(MalformedResponse\)$/,
	);
});

test("model discovery rejects whitespace-only provider, id and name", async () => {
	for (const body of [
		{ data: [{ providerID: "  ", id: "gpt-4", name: "GPT-4" }] },
		{ data: [{ providerID: "custom", id: "   ", name: "GPT-4" }] },
		{ data: [{ providerID: "custom", id: "gpt-4", name: "  " }] },
	]) {
		await expect(catalog(Response.json(body))).rejects.toThrow(
			/^OpenCode returned an invalid model catalog/,
		);
	}
});

test("every catalog entry round-trips to its native provider and model", async () => {
	const good = {
		variants: [],
		providerID: "fixture",
		id: "org/model",
		name: "Org Model",
	};
	expect(await catalog(Response.json({ data: [good] }))).toEqual({
		state: "models",
		models: [{ id: "fixture/org/model", label: "Org Model" }],
	});
	expect(await catalog(Response.json({ data: [] }))).toEqual({
		state: "not_connected",
	});
	for (const bad of [
		{ providerID: " fixture", id: "org/model", name: "Padded provider" },
		{ providerID: "fixture ", id: "org/model", name: "Trailing provider" },
		{ providerID: "fixture", id: " org/model", name: "Padded model" },
		{ providerID: "fixture", id: "org/model ", name: "Trailing model" },
		{ providerID: "a/b", id: "c", name: "Slashed provider" },
	]) {
		await expect(catalog(Response.json({ data: [bad] }))).rejects.toThrow(
			/^OpenCode returned an invalid model catalog/,
		);
	}
	// One unrepresentable entry fails the whole catalog, not just that entry.
	await expect(
		catalog(
			Response.json({
				data: [good, { providerID: "a/b", id: "c", name: "Slashed provider" }],
			}),
		),
	).rejects.toThrow(/^OpenCode returned an invalid model catalog/);
});

test("user-entered model references keep their existing whitespace handling", () => {
	expect(parseModelRef(" custom/org/model ")).toEqual({
		providerID: "custom",
		id: "org/model",
	});
	expect(parseModelRef("custom/a b")).toEqual({
		providerID: "custom",
		id: "a b",
	});
});

test("effort rejects invalid levels and unusable catalog variants before choosing a model", async () => {
	const model = { providerID: "fixture", id: "org/model" };
	const entry = { ...model, name: "Fixture", variants: [{ id: "low" }] };
	const resolve = (data: unknown[], effort: unknown) =>
		modelWithEffort(
			catalogClient(Response.json({ data })),
			"/checkout",
			model,
			effort,
			new AbortController().signal,
		);
	for (const effort of [null, false, 1, "HIGH", "unknown"])
		await expect(resolve([entry], effort)).rejects.toThrow(
			"Invalid Archon effort",
		);
	for (const data of [[], [entry, entry], [{ ...entry, providerID: "other" }]])
		await expect(resolve(data, "high")).rejects.toThrow("unique catalog entry");
	for (const variants of [
		null,
		"high",
		[null],
		[{ id: 1 }],
		[{ id: " " }],
		[{ id: "low" }, { id: "low" }],
	])
		await expect(resolve([{ ...entry, variants }], "high")).rejects.toThrow(
			/variant/,
		);
	for (const variants of [[], [{ id: "none" }, { id: "custom" }]])
		await expect(resolve([{ ...entry, variants }], "high")).rejects.toThrow(
			"no reasoning variant",
		);
});

test("discovery lists only selectable reasoning variants and keeps native settings private", async () => {
	const entry = {
		providerID: "local",
		id: "org/model",
		name: "Org Model",
		settings: { private: "sensitive" },
	};
	const read = (variants: unknown) =>
		catalog(Response.json({ data: [{ ...entry, variants }] }));
	const model = { id: "local/org/model", label: "Org Model" };
	for (const [variants, levels] of [
		[
			["low", "custom", "high", "thinking"],
			["low", "high"],
		],
		[["thinking"], ["thinking"]],
		[["custom"], undefined],
	] as const) {
		expect(await read(variants.map((id) => ({ id })))).toEqual({
			state: "models",
			models: [
				{ ...model, ...(levels ? { reasoningLevels: [...levels] } : {}) },
			],
		});
	}
	for (const variants of [
		null,
		"high",
		[null],
		[{ id: 1 }],
		[{ id: " " }],
		[{ id: "low" }, { id: "low" }],
	])
		await expect(read(variants)).rejects.toThrow(/variant/);
});
