import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { textOf, toolName } from "../src/providers.ts";
import { createWebTools, type WebDetails } from "../src/web.ts";

type Execute = ExtensionToolContext["executeTool"];

function response(name: string, raw?: JsonObject, error?: string, durationMs: number | null = 1) {
  return {
    toolCall: { type: "toolCall" as const, id: "web/1", name, arguments: {} },
    result: { content: [{ type: "text" as const, text: error ?? "Converted by Pi" }], details: {}, structuredContent: raw },
    isError: !!error || raw?.isError === true,
    durationMs: durationMs ?? undefined,
  };
}

const block = (text: string) => ({ type: "text", text });
const wrap = (text: string) => ({ content: [block(text)] });
const exaHit = (url: string, body = "Excerpt") => `Title: Exa title\nURL: ${url}\nPublished: 2026-11-27\nAuthor: Author\nHighlights:\n${body}`;
const exaText = wrap(exaHit("https://example.org/a"));
const exaFetch = wrap("# Page title\nURL: https://example.org/page\nPublished: 2026-11-27\nAuthor: Author\n\nRemote page content.");
const query = { kind: "search", query: "Pi MCP docs" } as const;

function mockCalls(t: TestContext, execute: Execute) {
  const call = t.mock.fn(execute);
  return { call, names: () => call.mock.calls.map(({ arguments: [name] }) => name) };
}

test("routes the actual tool arguments, including a PDF with a query string", async (t) => {
  const web = createWebTools();
  const { call } = mockCalls(t, async (name) => {
    if (name === toolName("exa", "search")) return response(name, exaText);
    if (name === toolName("exa", "fetch")) return response(name, exaFetch);
    return response(name, wrap(JSON.stringify({ results: [{ url: "https://example.org/paper.PDF", excerpts: ["A PDF excerpt."] }] })));
  });
  const search = await web.execute({ ...query, objective: "Find recent changes" }, call);
  const fetch = await web.execute({ kind: "fetch", url: "https://example.org/page" }, call);
  const pdf = await web.execute({ kind: "fetch", url: "https://example.org/paper.PDF?dl=1#page=1" }, call);
  assert.deepEqual(call.mock.calls.map(({ arguments: args }) => args.slice(0, 2)), [
    [toolName("exa", "search"), { query: "Pi MCP docs", objective: "Find recent changes", numResults: 5 }],
    [toolName("exa", "fetch"), { urls: ["https://example.org/page"], maxCharacters: 6000 }],
    [toolName("parallel", "fetch"), { urls: ["https://example.org/paper.PDF?dl=1#page=1"], full_content: false }],
  ]);
  assert.match(textOf(search.content), /2026-11-27.*Author/);
  assert.ok("results" in search.structuredContent);
  assert.equal(search.structuredContent.results[0].text, "Excerpt");
  assert.equal(search.structuredContent.omitted, false);
  assert.match(textOf(fetch.content), /Remote page content/);
  assert.match(textOf(pdf.content), /"excerpt":true[\s\S]*A PDF excerpt/);
});

test("all dispatches both providers in parallel, uses structuredContent first, and deduplicates only exact URLs", { timeout: 2000 }, async (t) => {
  const url = "https://example.org/a";
  const { promise, resolve } = Promise.withResolvers<void>();
  const raw: JsonObject = {
    structuredContent: { results: [
      { url, title: "Same URL", excerpts: ["Duplicate hit"] },
      { url: url + "?lang=ja", title: "Japanese", publish_date: "2025-05-02", acquired_at: "2026-11-27T00:00:00Z", excerpts: ["Parallel excerpt."] },
      { url: url + "#part", excerpts: ["Fragment"] },
    ] },
    content: [block("Duplicate representation")],
  };
  const { call, names } = mockCalls(t, async (name) => {
    if (name === toolName("exa", "search")) {
      await promise;
      return response(name, wrap([exaHit(url), exaHit(url.replace("https:", "http:")), exaHit(url + "/")].join("\n\n---\n\n")));
    }
    resolve();
    return response(name, raw);
  });
  const result = await createWebTools().execute({ ...query, provider: "all" }, call);
  const output = textOf(result.content);
  assert.deepEqual(names(), [toolName("exa", "search"), toolName("parallel", "search")]);
  assert.equal(result.isError, false);
  assert.match(output, /Sources: exa, parallel/);
  assert.equal(output.match(/"url":"https:\/\/example.org\/a"/g)?.length, 1);
  for (const value of [url + "?lang=ja", url + "#part", "http://example.org/a", url + "/", "2025-05-02", "2026-11-27T00:00:00Z"]) {
    assert.ok(output.includes(value), value);
  }
  assert.doesNotMatch(output, /Duplicate hit|Duplicate representation/);
  assert.ok("results" in result.structuredContent);
  assert.deepEqual(result.structuredContent.results.map((hit) => hit.url), [url, "http://example.org/a", url + "?lang=ja", url + "/", url + "#part"]);
  for (const { text, ...metadata } of result.structuredContent.results) {
    assert.ok(output.includes(JSON.stringify(metadata)));
    assert.ok(text && output.includes(text));
  }
});

test("keeps search ranks and counts within per-hit and complete output budgets", async () => {
  const urls = Array.from({ length: 21 }, (_, i) => `https://example.org/${i}`);
  const raw = wrap(urls.map((url, i) => exaHit(url, `Summary ${i}. ${"長い段落🙂".repeat(100)}`)).join("\n\n---\n\n"));
  const web = createWebTools();
  for (const limit of [1, 3, undefined, 20]) {
    const count = limit ?? 5;
    const result = await web.execute({ ...query, limit }, async (name) => response(name, raw));
    const output = textOf(result.content);
    assert.equal(result.isError, false);
    assert.equal(result.details.count, count);
    assert.equal(result.details.omitted, true);
    assert.ok(output.length <= 4000);
    assert.match(output, /Some results or text omitted/);
    assert.ok("results" in result.structuredContent);
    assert.equal(result.structuredContent.omitted, true);
    assert.ok(JSON.stringify(result.structuredContent).length <= 4000);
    assert.deepEqual(result.structuredContent.results.map(({ url }) => url), urls.slice(0, count));
    for (const [i, { text, ...metadata }] of result.structuredContent.results.entries()) {
      assert.ok(text && text.startsWith(`Summary ${i}.`) && text.isWellFormed());
      assert.ok(JSON.stringify(text).length - 2 <= 500);
      assert.ok(output.includes(text) && output.includes(JSON.stringify(metadata)));
    }
  }
});

test("reports failure when no search results fit, without retrying a successful provider response", async (t) => {
  const raw = { structuredContent: { results: [
    { url: "https://example.org/page", title: "Long title ".repeat(500), highlights: ["Search excerpt"] },
  ] } };
  const { call, names } = mockCalls(t, async (name) => response(name, raw));
  const result = await createWebTools().execute(query, call);
  const output = textOf(result.content);
  assert.deepEqual(names(), [toolName("exa", "search")]);
  assert.equal(result.isError, true);
  assert.equal(result.details.count, 0);
  assert.equal(result.details.omitted, true);
  assert.match(output, /Sources: exa[\s\S]*No search results fit/);
  assert.doesNotMatch(output, /"url":|Search excerpt/);
  assert.ok(output.length <= 4000);
  assert.ok("results" in result.structuredContent);
  assert.deepEqual(result.structuredContent.results, []);
  assert.equal(result.structuredContent.isError, true);
  assert.equal(result.structuredContent.omitted, true);
});

test("keeps useful search excerpts when no paragraph fits whole", async () => {
  const english = "Pi delegates MCP transport and authentication to the host. ";
  const japanese = "検索結果の出典を確認できます。🙂";
  const hits = [
    exaHit("https://example.org/en", ["Boilerplate passage. ".repeat(50), english.repeat(500)].join("\n\n")),
    exaHit("https://example.org/ja", japanese.repeat(500)),
  ];
  const result = await createWebTools().execute(query, async (name) => response(name, wrap(hits.join("\n\n---\n\n"))));
  const output = textOf(result.content);
  assert.equal(result.isError, false);
  assert.ok(output.includes(english.trim()));
  assert.ok(output.includes(japanese));
  assert.doesNotMatch(output, /Boilerplate passage/);
  assert.match(output, /Some results or text omitted/);
  assert.ok(output.length <= 4000);
  assert.ok(output.isWellFormed());
});

test("search uses the objective or query to keep relevant later paragraphs in their original order", async () => {
  const navigation = "Navigation menu. ".repeat(27).trimEnd();
  const runtime = "Node.js 24 is the supported runtime.";
  const workspace = "The workspace runtime must be selected before opening a project.";
  const raw = wrap(exaHit("https://example.org/runtime", [navigation, runtime, workspace].join("\n\n")));
  for (const request of [{ ...query, query: "workspace runtime" }, { ...query, query: "navigation", objective: "workspace runtime" }]) {
    const search = await createWebTools().execute(request, async (name) => response(name, raw));
    assert.ok("results" in search.structuredContent);
    assert.equal(search.structuredContent.results[0].text, `${runtime}\n\n${workspace}`);
    assert.equal(search.structuredContent.omitted, true);
    assert.doesNotMatch(textOf(search.content), /Navigation menu/);
  }
});

test("search keeps Markdown and links whole when the excerpt fits, and omits oversized blocks", async () => {
  const complete = ["```sh\ncommand 1\n\ncommand 2\n```", "| A | B |\n| --- | --- |\n| 1 | 2 |", "See [details](https://example.org/help)."].join("\n\n");
  const bodies = [
    complete,
    "```sh\n" + "line of code\n".repeat(50) + "```",
    "| A | B |\n| --- | --- |\n" + "| first | second |\n".repeat(30),
    `See [details][doc].\n\n[doc]: https://example.org/${"x".repeat(550)}`,
    `See https://example.org/${"x".repeat(550)}`,
  ];
  const raw = wrap(bodies.map((body, i) => exaHit(`https://example.org/${i}`, body)).join("\n\n---\n\n"));
  const search = await createWebTools().execute(query, async (name) => response(name, raw));
  assert.equal(search.isError, false);
  assert.ok("results" in search.structuredContent);
  assert.deepEqual(search.structuredContent.results.map(({ text }) => text), [complete, undefined, undefined, undefined, undefined]);
  assert.equal(search.structuredContent.omitted, true);
  const output = textOf(search.content);
  assert.ok(output.includes(complete));
  assert.doesNotMatch(output, /line of code|first \| second|\[doc\]|https:\/\/example\.org\/x/);
});

test("counts JSON escaping for both search excerpts and fetched blocks", async () => {
  const web = createWebTools();
  const url = "https://example.org/";
  const escaped = '"\\\u0001🙂';
  const paragraph = escaped.repeat(550);
  const search = await web.execute(query, async (name) => response(name, wrap(exaHit(url, paragraph))));
  assert.ok("results" in search.structuredContent);
  const excerpt = search.structuredContent.results[0].text;
  assert.ok(excerpt && excerpt.isWellFormed() && excerpt.length < paragraph.length && paragraph.startsWith(excerpt));
  assert.ok(textOf(search.content).includes(excerpt));
  assert.equal(search.structuredContent.omitted, true);
  assert.ok(JSON.stringify(excerpt).length - 2 <= 500);
  assert.ok(JSON.stringify(search.structuredContent).length <= 4000);

  const body = `First paragraph.\n\n${escaped.repeat(15)}`;
  const raw = { structuredContent: { results: [{ url, text: body }] } };
  const fetch = await web.execute({ kind: "fetch", url, maxChars: 256 }, async (name) => response(name, raw));
  assert.ok("page" in fetch.structuredContent);
  assert.equal(fetch.structuredContent.page?.text, "First paragraph.");
  assert.equal(fetch.structuredContent.omitted, true);
  assert.ok(JSON.stringify(fetch.structuredContent).length <= 256);
  assert.ok(textOf(fetch.content).length <= 256);
  assert.doesNotMatch(textOf(fetch.content), /\u0001/);
});

test("focused fetch favors relevant paragraphs and keeps fenced code, tables, and inline links intact", async (t) => {
  const fence = "```sh\npermission 1\n\npermission 2\n```";
  const table = "| Permission | Role |\n| --- | --- |\n| Read | User |";
  const link = "See [permission details](https://example.org/roles) for details.";
  const excerpts = ["Unrelated fluff ".repeat(20), fence, table + "\n" + "| Oversize | " + "x".repeat(500) + " |", link, "Permission policy: read-only.", "```md\npermission with missing closing fence"];
  const { call } = mockCalls(t, async (name) => response(name, { structuredContent: { results: [{
    url: "https://example.org/roles", excerpts, full_content: "Full body should not be used.",
  }] }, content: [] }));
  const result = await createWebTools().execute({ kind: "fetch", url: "https://example.org/roles", objective: "Permission policy", maxChars: 350 }, call);
  const output = textOf(result.content);
  assert.deepEqual(call.mock.calls[0].arguments.slice(0, 2), [toolName("parallel", "fetch"), {
    urls: ["https://example.org/roles"], objective: "Permission policy", full_content: false,
  }]);
  assert.equal(result.isError, false);
  for (const value of [fence, link, "Permission policy: read-only.", "Some results or text omitted"]) assert.ok(output.includes(value), value);
  assert.doesNotMatch(output, /Unrelated fluff|Full body|\| Permission|missing closing fence/);
  assert.ok(output.length <= 350);
  assert.ok("page" in result.structuredContent);
  assert.equal(result.structuredContent.page?.text, [fence, link, "Permission policy: read-only."].join("\n\n"));
  assert.equal(result.structuredContent.page?.excerpt, true);
  assert.ok(JSON.stringify(result.structuredContent).length <= 350);
});

test("preserves a fitting table and falls back to JSON text only when structuredContent cannot be used", async () => {
  const table = "| A | B |\n| --- | --- |\n| 1 | 2 |";
  const reply = { structuredContent: { changed: true }, ...wrap(JSON.stringify({ results: [{ url: "https://example.org/", full_content: table }] })) };
  const result = await createWebTools().execute({ kind: "fetch", url: "https://example.org/", provider: "parallel" }, async (name) => response(name, reply));
  assert.equal(result.isError, false);
  assert.ok(textOf(result.content).includes(table));
});

test("reports missing page text instead of returning a partial fence or table", async () => {
  const bodies = [
    "```sh\n" + "code inside fence\n".repeat(100) + "```",
    "| Table header | Value |\n| --- | --- |\n" + "| Table row | Value |\n".repeat(100),
  ];
  const web = createWebTools();
  for (const body of bodies) {
    const raw = wrap(`# ${"Long title ".repeat(8).trimEnd()}\nURL: https://example.org/page\n\n${body}`);
    const result = await web.execute({ kind: "fetch", url: "https://example.org/page", maxChars: 256 }, async (name) => response(name, raw));
    const output = textOf(result.content);
    assert.equal(result.isError, true);
    assert.equal(result.details.omitted, true);
    assert.match(output, /Sources: exa[\s\S]*"url":"https:\/\/example.org\/page"/);
    assert.match(output, /No page text returned/);
    assert.doesNotMatch(output, /```|code inside fence|Table header|Table row/);
    assert.ok(output.length <= 256);
    assert.ok("page" in result.structuredContent);
    assert.equal(result.structuredContent.isError, true);
    assert.equal(result.structuredContent.omitted, true);
    assert.equal(result.structuredContent.page?.url, "https://example.org/page");
    assert.equal(result.structuredContent.page?.text, undefined);
  }
  const missing = { structuredContent: { results: [{ url: "https://example.org/page" }] } };
  const result = await web.execute({ kind: "fetch", url: "https://example.org/page", provider: "exa" }, async (name) => response(name, missing));
  assert.deepEqual(JSON.parse(JSON.stringify(result.structuredContent)), { outcomes: [{ provider: "exa", error: "empty result" }], isError: true, omitted: false });
});

test("distinguishes empty results, malformed responses, MCP errors, and transport exceptions", async (t) => {
  const web = createWebTools();
  const cases = [
    { outcome: response("", { structuredContent: { results: [] }, ...exaText }), reason: /empty result/ },
    { outcome: response("", wrap("No search results found. Please try a different query.")), reason: /empty result/ },
    { outcome: response("", wrap("{not JSON")), reason: /malformed response/ },
    { outcome: response("", wrap(exaHit("ftp://example.org"))), reason: /malformed response/ },
    { outcome: response("", { ...wrap("Trouble"), isError: true }), reason: /MCP tool returned an error/ },
    { outcome: response("", undefined, "MCP HTTP request failed with status 503"), reason: /MCP request failed \(HTTP 503\)/ },
  ];
  for (const { outcome, reason } of cases) {
    const { call, names } = mockCalls(t, async () => outcome);
    const result = await web.execute({ ...query, provider: "exa" }, call);
    assert.deepEqual(names(), [toolName("exa", "search")]);
    assert.equal(result.isError, true);
    assert.match(textOf(result.content), reason);
  }
  const threw = await web.execute({ ...query, provider: "parallel" }, async () => { throw new Error("transport threw"); });
  assert.match(textOf(threw.content), /MCP call failed/);
});

test("reports partial success and both failures; does not fall back from a rejected preflight", async (t) => {
  const web = createWebTools();
  const { call, names } = mockCalls(t, async (name) => name === toolName("exa", "search")
    ? response(name, undefined, "MCP HTTP request failed with status 503")
    : response(name, wrap(JSON.stringify({ results: [{ url: "https://example.org/ok", excerpts: ["Parallel result"] }, {}] }))));
  const partial = await web.execute(query, call);
  assert.deepEqual(names(), [toolName("exa", "search"), toolName("parallel", "search")]);
  assert.equal(partial.isError, false);
  assert.match(textOf(partial.content), /Sources: parallel[\s\S]*exa: MCP request failed \(HTTP 503\)[\s\S]*parallel: partial response/);
  const mixed = await web.execute({ ...query, provider: "all" }, call);
  assert.deepEqual(mixed, partial);
  const both = await web.execute({ ...query, provider: "all" }, async (name) => response(name, wrap("bad")));
  assert.equal(both.isError, true);
  assert.match(textOf(both.content), /exa: malformed response\nparallel: malformed response/);
  const { call: denied, names: deniedNames } = mockCalls(t, async (name) => response(name, undefined, "not allowed", null));
  const rejected = await web.execute(query, denied);
  assert.equal(rejected.isError, true);
  assert.deepEqual(deniedNames(), [toolName("exa", "search")]);
  assert.match(textOf(rejected.content), /MCP tool call rejected by Pi/);
});

test("warns that Exa text may not match the objective after a focused Parallel fetch fails", async (t) => {
  const { call, names } = mockCalls(t, async (name) => name === toolName("parallel", "fetch")
    ? response(name, undefined, "MCP HTTP request failed with status 503")
    : response(name, exaFetch));
  const request = { kind: "fetch", url: "https://example.org/page", objective: "Find supported versions" } as const;
  const result = await createWebTools().execute(request, call);
  assert.deepEqual(names(), [toolName("parallel", "fetch"), toolName("exa", "fetch")]);
  assert.deepEqual(call.mock.calls[0].arguments[1], { urls: [request.url], objective: request.objective, full_content: false });
  assert.deepEqual(call.mock.calls[1].arguments[1], { urls: [request.url], maxCharacters: 6000 });
  assert.equal(result.isError, false);
  const output = textOf(result.content);
  assert.match(output, /parallel: MCP request failed \(HTTP 503\)/);
  assert.match(output, /exa: .*may not match the objective/);
  assert.match(output, /Remote page content/);
});

test("reports a 429 fallback in display details without forwarding raw errors or progress text", async () => {
  const updates: WebDetails[] = [];
  const result = await createWebTools().execute(query, async (name) => name === toolName("exa", "search")
    ? response(name, undefined, "MCP HTTP request failed with status 429\nAuthorization: Bearer secret")
    : response(name, { structuredContent: { results: [{ url: "https://example.org/", excerpts: ["Search excerpt"] }] } }),
  undefined, { onUpdate: ({ content, details }) => {
    assert.deepEqual(content, []);
    updates.push(details);
  } });
  assert.deepEqual(updates, [
    { running: ["exa"] },
    { running: ["parallel"], after: "exa: rate limited (429; skipped for this task)" },
  ]);
  assert.equal(result.details.count, 1);
  assert.equal(result.details.omitted, false);
  assert.doesNotMatch(JSON.stringify(result.details), /secret|Search excerpt|https:/);
  assert.doesNotMatch(textOf(result.content), /secret|Trying/);
});

test("HTTP 429 blocks retries in the same task and a surfaced Retry-After extends the block", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-29T12:00:00Z") });
  const web = createWebTools();
  const { call, names } = mockCalls(t, async (name) => response(name, undefined, "MCP HTTP request failed with status 429\nRetry-After: 5"));
  for (const advance of [0, 1000, 5000]) {
    t.mock.timers.tick(advance);
    web.startTask();
    const result = await web.execute({ ...query, provider: "exa" }, call);
    assert.match(textOf(result.content), /rate limited \(429; retry after/);
    await web.execute({ kind: "fetch", url: "https://example.org/", provider: "exa" }, call);
  }
  assert.deepEqual(names(), [toolName("exa", "search"), toolName("exa", "search")]);
});

test("a keyless Exa rate-limit notice suppresses same-task calls without persisting to the next task", async (t) => {
  const web = createWebTools();
  const { call, names } = mockCalls(t, async (name) => response(name, { ...wrap("You've hit Exa's free MCP rate limit."), isError: true }));
  const request = { ...query, provider: "exa" } as const;
  await web.execute(request, call);
  await web.execute(request, call);
  assert.equal(names().length, 1);
  web.startTask();
  await web.execute(request, call);
  assert.equal(names().length, 2);
});

test("a provider-side timeout before the deadline falls back without resetting the deadline", async (t) => {
  const { call, names } = mockCalls(t, async (name) => name === toolName("exa", "search")
    ? response(name, undefined, "MCP request timed out after 1000ms")
    : response(name, wrap(JSON.stringify({ results: [{ url: "https://example.org/ok", excerpts: ["Parallel result"] }] }))));
  const result = await createWebTools().execute(query, call);
  assert.deepEqual(names(), [toolName("exa", "search"), toolName("parallel", "search")]);
  const firstSignal = call.mock.calls[0].arguments[2]?.signal;
  assert.ok(firstSignal && !firstSignal.aborted);
  assert.equal(call.mock.calls[1].arguments[2]?.signal, firstSignal);
  assert.equal(result.isError, false);
  assert.match(textOf(result.content), /Sources: parallel[\s\S]*exa: timed out[\s\S]*Parallel result/);
});

test("one deadline signals cancellation and prevents starting a fallback after it expires", async (t) => {
  let aborted = false;
  const { call, names } = mockCalls(t, async (name, _args, options) => {
    const signal = options?.signal;
    assert.ok(signal);
    await sleep(2500, undefined, { signal }).catch(() => { aborted = signal.aborted; });
    return response(name, undefined, "MCP request aborted");
  });
  const start = performance.now();
  const result = await createWebTools().execute(query, call, undefined, { timeoutMs: 50 });
  assert.ok(aborted);
  assert.ok(performance.now() - start < 1000);
  assert.equal(result.isError, true);
  assert.match(textOf(result.content), /exa: timed out/);
  assert.deepEqual(result.structuredContent, { results: [], outcomes: [{ provider: "exa", error: "timed out" }], isError: true, omitted: false });
  assert.deepEqual(names(), [toolName("exa", "search")]);
});

test("rejects a non-HTTP URL without making a request", async () => {
  const web = createWebTools();
  const noCalls: Execute = async () => assert.fail("Unexpected request");
  for (const url of ["file:///tmp/log", "https:example.org/", "https://user:secret@example.org/"]) {
    await assert.rejects(web.execute({ kind: "fetch", url }, noCalls), /public HTTP\(S\) URL/);
  }
  await assert.rejects(web.execute({ ...query, query: " " }, noCalls), /non-blank search query/);
});
