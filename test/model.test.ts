import { expect, test } from "bun:test";
import { OpenCode } from "@opencode/client";
import { listChatModels } from "../src/model";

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
