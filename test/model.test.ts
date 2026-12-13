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
	expect(await catalog(Response.json({ data: [] }))).toEqual({ models: [] });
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
	const good = { providerID: "fixture", id: "org/model", name: "Org Model" };
	expect(await catalog(Response.json({ data: [good] }))).toEqual({
		models: [{ id: "fixture/org/model", label: "Org Model" }],
	});
	expect(await catalog(Response.json({ data: [] }))).toEqual({ models: [] });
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

test("model details require an unambiguous base price, context window and variant evidence", async () => {
	const base = { input: 1, output: 0 };
	const entry = {
		providerID: "local",
		id: "org/model",
		name: "Org Model",
		cost: [{ ...base, input: 3, tier: { type: "context", size: 12000 } }, base],
		limit: { context: 24000 },
		variants: [{ id: "thinking" }],
		settings: { private: "sensitive" },
	};
	const read = async (patch: object) =>
		(await catalog(Response.json({ data: [{ ...entry, ...patch }] })))
			.models[0];
	const details = {
		provider: "local",
		modelId: "org/model",
		cost: base,
		contextWindow: 24000,
	};
	expect(await read({})).toEqual({
		id: "local/org/model",
		label: "Org Model",
		details: { ...details, reasoning: true },
	});
	expect(await read({ variants: [] })).toMatchObject({
		details: { ...details, reasoning: false },
	});
	for (const patch of [
		{ cost: [] },
		{ cost: [entry.cost[0]] },
		{ cost: [base, base] },
		{ cost: [{ ...base, input: "1" }] },
		{ cost: [{ ...base, output: -1 }] },
		{ limit: { context: "24000" } },
		{ limit: { context: 0 } },
		{ variants: null },
		{ variants: [{ id: 1 }] },
	])
		expect(await read(patch)).not.toHaveProperty("details");
});
