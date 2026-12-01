import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { createCodemodeExtension, createToolSearchExtension } from "@earendil-works/pi-coding-agent";
import { StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { BACKENDS } from "../src/providers.ts";
import { piSession } from "./pi-session.ts";

test("Pi registers scoped backends and gives a model without web search only the two unified tools", { timeout: 5000 }, async (t) => {
  const pending = Promise.withResolvers<void>();
  t.after(() => pending.resolve());
  const started = Promise.withResolvers<void>();
  const cancelled: number[] = [];
  const posts: { name: string; arguments: unknown }[] = [];
  const parents: string[] = [];
  let requestSignal: AbortSignal | null | undefined;
  let hangingId: number | undefined;

  const { session, faux } = await piSession(t, (entry) => {
    const backend = Object.values(BACKENDS).find(({ server }) => server === entry.name);
    assert.ok(backend && "url" in entry.config);
    assert.equal(entry.config.url, backend.url);
    return new StreamableHttpTransport({ url: entry.config.url, fetch: async (_url, options) => {
      const { id, method, params } = JSON.parse(String(options?.body));
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "initialize":
          return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: entry.name, version: "1" } });
        case "tools/list":
          await sleep(35);
          return reply({ tools: [
            { name: backend.search, inputSchema: { type: "object", required: ["objective", backend === BACKENDS.exa ? "query" : "search_queries"] } },
            { name: backend.fetch, inputSchema: { type: "object", required: ["urls"] } },
            { name: "other_tool", inputSchema: { type: "object" } },
          ] });
        case "tools/call": {
          posts.push(params);
          if (params.arguments.query === "cancel me") {
            requestSignal = options?.signal;
            hangingId = id;
            started.resolve();
            await pending.promise;
            return reply({ content: [] });
          }
          if (entry.name === "kensaku_exa") {
            const text = `Title: Pi\nURL: https://example.org/pi\nPublished: N/A\nAuthor: N/A\nHighlights:\n${"x".repeat(22_000)}\n\nShort excerpt from the middle.\n\n${"y".repeat(22_000)}`;
            return reply({ content: [{ type: "text", text }] });
          }
          return reply({
            structuredContent: { results: [{ url: "https://example.org/manual.pdf", title: "Manual", excerpts: ["Relevant PDF passage."] }], errors: [] },
            content: [{ type: "text", text: "Duplicate representation" }],
          });
        }
        case "notifications/cancelled":
          cancelled.push(params.requestId);
          break;
        default:
          assert.equal(method, "notifications/initialized");
      }
      return new Response(null, { status: 202 });
    } });
  }, (pi) => {
    pi.on("tool_call", (event) => {
      if (event.parentToolCallId) parents.push(event.parentToolCallId);
    });
  });

  const progress = new Map<string, unknown>();
  t.after(session.subscribe((event) => {
    if (event.type === "tool_execution_update" && !event.parentToolCallId) {
      assert.deepEqual(event.partialResult.content, []);
      progress.set(event.toolName, event.partialResult.details);
    }
  }));
  faux.setResponses([
    (context) => {
      assert.deepEqual(getCurrentTools(context.messages).map(({ name }) => name).sort(), ["web_fetch", "web_search"]);
      return fauxAssistantMessage([
        fauxToolCall("web_search", { query: "Pi documentation" }, { id: "search" }),
        fauxToolCall("web_fetch", { url: "https://example.org/manual.pdf", objective: "Find the first instruction" }, { id: "fetch" }),
      ]);
    },
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Search and fetch");
  assert.deepEqual(parents.sort(), ["fetch", "search"]);
  assert.ok(posts.some((post) => post.name === "web_search_exa"));
  assert.ok(posts.some((post) => post.name === "web_fetch" && (post.arguments as { full_content: boolean }).full_content === false));
  assert.equal(posts.length, 2);
  assert.deepEqual(progress, new Map([["web_search", { running: ["exa"] }], ["web_fetch", { running: ["parallel"] }]]));
  assert.equal(session.getCallableToolNames().filter((name) => name.startsWith("mcp__")).length, 4);
  assert.ok(!session.getCallableToolNames().some((name) => name.endsWith("other_tool")));
  const results = session.messages.filter((message) => message.role === "toolResult");
  assert.equal(results.length, 2);
  assert.ok(results.every((message) => !message.isError));
  const text = JSON.stringify(results.map((message) => message.content));
  assert.match(text, /Short excerpt from the middle/);
  assert.match(text, /Relevant PDF passage/);
  assert.doesNotMatch(text, /Duplicate representation/);

  faux.setResponses([fauxAssistantMessage(fauxToolCall("web_search", { query: "cancel me" }))]);
  const prompt = session.prompt("Cancel a pending search");
  await Promise.race([started.promise, prompt.then(() => assert.fail("MCP request did not start"))]);
  await session.abort();
  await prompt;
  assert.deepEqual(cancelled, [hangingId]);
  assert.equal(requestSignal?.aborted, false); // Pi 1.7 ends the MCP wait, not the in-flight HTTP POST.
  assert.equal(posts.length, 3); // No fallback after a user abort.
});

test("Pi's denylist keeps the default tools and only the unified Web entry points active", { timeout: 5000 }, async (t) => {
  const calls: string[] = [];
  const { session, faux } = await piSession(t, (entry) => new StreamableHttpTransport({ url: "https://example.org/mcp", fetch: async (_url, options) => {
    const { id, method, params } = JSON.parse(String(options?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: entry.name, version: "1" } });
    if (method === "tools/list") return reply({ tools: [{ name: "web_search_exa", inputSchema: { type: "object" } }] });
    if (method === "tools/call") {
      calls.push(entry.name);
      return reply({ content: [{ type: "text", text: "Title: Pi\nURL: https://example.org/pi\nPublished: N/A\nAuthor: N/A\nText: Example excerpt" }] });
    }
    return new Response(null, { status: 202 });
  } }), async (pi) => {
    await createCodemodeExtension()(pi);
    await createToolSearchExtension()(pi);
    pi.registerMcpServer("exa", { url: "https://example.org/mcp", exposure: "direct" });
    pi.registerMcpServer("parallel", { url: "https://example.org/parallel", exposure: "deferred" });
  }, { excludeTools: ["codemode", "tool_search", "mcp__exa__*", "mcp__parallel__*"] });

  faux.setResponses([
    (context) => {
      assert.deepEqual(getCurrentTools(context.messages).map(({ name }) => name).sort(), ["bash", "edit", "read", "web_fetch", "web_search", "write"]);
      return fauxAssistantMessage(fauxToolCall("web_search", { query: "Pi documentation" }));
    },
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Search while keeping the default tools");
  assert.deepEqual(calls, ["kensaku_exa"]);
  assert.ok(session.messages.some((message) => message.role === "toolResult" && !message.isError));
  assert.ok(!session.getCallableToolNames().some((name) => /^mcp__(exa|parallel)__/.test(name)));
});
