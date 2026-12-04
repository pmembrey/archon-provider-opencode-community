import { expect, test } from "bun:test";
import { OpenCode } from "@opencode/client";
import { listChatModels, parseModelRef } from "../src/model";

function catalog(response: Response) {
	const client = OpenCode.make({
		baseUrl: "http://fixture.invalid",
		fetch: Object.assign(async () => response, {
			preconnect: fetch.preconnect,
		}),
	});
	return listChatModels(client, "/checkout", new AbortController().signal);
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
