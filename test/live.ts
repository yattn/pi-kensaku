import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { textOf } from "../src/providers.ts";
import { piSession } from "./pi-session.ts";

const provider = process.env.KENSAKU_LIVE;

function diagnostic(result?: ToolResultMessage) {
  return [textOf(result?.content), ...result?.nestedCalls?.calls.map((call) => call.error) ?? []].filter(Boolean).join("\n");
}

test("official MCP: one anonymous search and one fetch", { skip: !provider, timeout: 150_000 }, async (t) => {
  assert.ok(provider === "exa" || provider === "parallel", "Set KENSAKU_LIVE to exa or parallel.");
  const { session, faux } = await piSession(t);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("web_search", { query: "Pi agent MCP documentation", provider, limit: 1 })),
    fauxAssistantMessage("Search complete"),
    fauxAssistantMessage(fauxToolCall("web_fetch", { url: "https://example.com/", provider, objective: "Find the main heading and its purpose" })),
    fauxAssistantMessage("Fetch complete"),
  ]);
  await session.prompt("Search once");
  const result = () => session.messages.findLast((message) => message.role === "toolResult");
  const search = result();
  assert.ok(search && !search.isError, diagnostic(search));
  assert.match(textOf(search.content), /"url":"https?:\/\//);
  await session.prompt("Fetch once");
  const fetch = result();
  assert.ok(fetch && !fetch.isError, diagnostic(fetch));
  assert.match(textOf(fetch.content), /Example Domain/i);
});
