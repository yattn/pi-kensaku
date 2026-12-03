import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";
import { StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { render } from "../src/output.ts";
import { BACKENDS, record, textOf } from "../src/providers.ts";
import { createReferences, readReference, type RetainedPage } from "../src/references.ts";
import { piSession } from "./pi-session.ts";

const url = "https://example.org/manual";
const source = { url, source: "parallel" } as const;
const fixture = (blocks: string[]): RetainedPage => ({ ...source, blocks, incomplete: false });

function retain(store: ReturnType<typeof createReferences>, page: RetainedPage) {
  const offer = store.offer(page);
  assert.ok(offer && "ref" in offer.fields && offer.commit);
  offer.commit();
  return offer.fields.ref;
}

test("retains a fixed number of pages in one session, without treating a reference as a file path", () => {
  const store = createReferences();
  const refs = Array.from({ length: 5 }, (_, i) => retain(store, fixture([`Page ${i}`])));
  assert.throws(() => store.get(refs[0]), /expired/);
  assert.deepEqual(store.get(refs[1]).blocks, ["Page 1"]);
  assert.deepEqual(store.get(refs[4]).blocks, ["Page 4"]);
  assert.throws(() => store.get("../a.txt"), /Invalid page reference/);
  assert.throws(() => store.get(refs[4].replace(/\.\d+$/, ".999")), /Invalid page reference/);
  assert.throws(() => createReferences().get(refs[4]), /another or closed session/);
  store.close();
  assert.throws(() => store.get(refs[4]), /another or closed session/);
  assert.equal(store.offer(fixture(["Late response"])), undefined);
  // The UTF-8 size can exceed the limit even when the string length does not.
  assert.deepEqual(createReferences().offer(fixture(["漢".repeat(44_000)]))?.fields, { retentionError: "size_limit" });
});

test("only publishes a reference for omitted readable text, and a retention limit does not fail a fetch", () => {
  const store = createReferences();
  const body = ["Short introduction.", "x".repeat(128 * 1024)];
  const attempts = [{ provider: "parallel" as const, pages: [{ url, body }] }];
  const limited = render(attempts, 1, 256, "fetch", undefined, store.offer);
  assert.ok("retentionError" in limited.structuredContent);
  assert.equal(limited.structuredContent.retentionError, "size_limit");
  assert.equal(limited.structuredContent.ref, undefined);
  assert.equal(limited.isError, false);
  assert.match(textOf(limited.content), /Not retained: size limit/);
  assert.ok(textOf(limited.content).length <= 256 && JSON.stringify(limited.structuredContent).length <= 256);

  const complete = [{ provider: "parallel" as const, pages: [{ url, body: ["Short introduction."] }] }];
  const incomplete = [{ provider: "parallel" as const, pages: [{ url, body: ["Short introduction.\n\n```md\nunclosed"] }] }];
  for (const pages of [complete, incomplete]) {
    const result = render(pages, 1, 256, "fetch", undefined, () => assert.fail("No omitted complete block to retain"));
    assert.doesNotMatch(textOf(result.content), /Ref:|unclosed/);
  }

  const normal = render(attempts, 1, 256, "fetch");
  const unavailable = render(attempts, 1, 256, "fetch", undefined, () => undefined);
  assert.deepEqual(unavailable, normal);
});

test("makes room for a reference without changing the fetch failure flag", () => {
  const store = createReferences();
  const fence = "```text\n" + "Long code line\n".repeat(50) + "```";
  const attempts = [{ provider: "parallel" as const, pages: [{ url, title: "x".repeat(80), body: [fence] }] }];
  const preview = render(attempts, 1, 256, "fetch");
  assert.equal(preview.isError, true);
  assert.match(textOf(preview.content), /"title"/); // Metadata alone fills the preview.

  const result = render(attempts, 1, 256, "fetch", undefined, store.offer);
  assert.equal(result.isError, true);
  assert.match(textOf(result.content), /No page text returned/);
  const ref = "ref" in result.structuredContent ? result.structuredContent.ref : undefined;
  assert.ok(ref && textOf(result.content).includes(ref));
  assert.ok(textOf(result.content).length <= 256 && JSON.stringify(result.structuredContent).length <= 256);
  const reread = readReference(store.get(ref), { maxChars: 1500 });
  assert.deepEqual(reread.structuredContent.blocks, [{ block: 1, text: fence }]);
});

test("reserves JSON space for a reference but keeps a preview if reserving would lose all its text", () => {
  const store = createReferences();
  const preferred = "The preferred paragraph.";
  const oversized = "Long omitted paragraph. ".repeat(100);
  const attempts = (body: string[]) => [
    { provider: "parallel" as const, error: "rate limited (429; retry after 2026-10-01T17:01:00.000Z)" },
    { provider: "exa" as const, note: "may not match the objective", pages: [{ url, body }] },
  ];
  const body = [preferred, "b".repeat(39), oversized];
  const preview = render(attempts(body), 1, 350, "fetch", preferred);
  assert.ok("page" in preview.structuredContent);
  assert.equal(preview.structuredContent.page?.text, body.slice(0, 2).join("\n\n"));
  const result = render(attempts(body), 1, 350, "fetch", preferred, store.offer);
  assert.equal(result.isError, false);
  assert.ok("ref" in result.structuredContent && result.structuredContent.ref);
  assert.equal(result.structuredContent.page?.text, preferred);
  assert.deepEqual(store.get(result.structuredContent.ref).blocks, body);
  assert.ok(textOf(result.content).length <= 350 && JSON.stringify(result.structuredContent).length <= 350);

  const withRoom = render(attempts(body), 1, 400, "fetch", preferred, store.offer);
  assert.ok("ref" in withRoom.structuredContent && withRoom.structuredContent.ref);
  assert.deepEqual(withRoom.structuredContent.page, preview.structuredContent.page);

  const solePreview = attempts(["b".repeat(67), oversized]);
  const normal = render(solePreview, 1, 350, "fetch");
  assert.equal(normal.isError, false);
  assert.deepEqual(render(solePreview, 1, 350, "fetch", undefined, store.offer), normal);
});

test("finds exact strings in whole Markdown blocks and continues within the JSON and text budgets", () => {
  const escaped = '"\\\u0001🙂'.repeat(13);
  const code = `\`\`\`text\nBefore\n照合語 ${escaped}\n\nAfter\n\`\`\``;
  const table = "| Head | Value |\n| --- | --- |\n| 照合語 | Found |";
  const page = fixture(["Intro.", code, table, "Oversized 照合語 " + "x".repeat(7000), "Closing paragraph."]);
  const bounded = readReference(page, { find: "照合語", maxChars: 425 });
  assert.deepEqual(bounded.structuredContent.blocks, [{ block: 2, text: code }]);
  assert.equal(bounded.structuredContent.nextBlock, 3);
  assert.ok(textOf(bounded.content).includes(code));
  assert.equal(bounded.structuredContent.omitted, true);
  assert.ok(textOf(bounded.content).length <= 425 && JSON.stringify(bounded.structuredContent).length <= 425);
  const continued = readReference(page, { find: "照合語", startBlock: bounded.structuredContent.nextBlock, maxChars: 425 });
  assert.deepEqual(continued.structuredContent.blocks, [{ block: 3, text: table }]);
  assert.ok(textOf(continued.content).includes(table));
  assert.equal(continued.structuredContent.omitted, true);
  assert.equal(continued.structuredContent.nextBlock, 4);
  for (const find of [".*", "closing"]) {
    const missing = readReference(page, { find, maxChars: 256 });
    assert.equal(missing.isError, false);
    assert.equal(missing.structuredContent.blocks.length, 0);
    assert.match(textOf(missing.content), /No matching blocks\./);
  }
  const positioned = readReference(page, { startBlock: 5, maxChars: 256 });
  assert.deepEqual(positioned.structuredContent.blocks, [{ block: 5, text: "Closing paragraph." }]);
  assert.throws(() => readReference(page, { startBlock: 6, maxChars: 256 }), /beyond the retained text/);
});

test("excerpts long plain text around the literal match within both output budgets", () => {
  const find = '照合語🙂"';
  const surrounding = '普通の文"\\\u0001🙂'.repeat(1000);
  const prose = `${surrounding} 直前 ${find} 直後 ${surrounding}`;
  const page = fixture([prose, `Another match: ${find}`]);
  const result = readReference(page, { find, maxChars: 350 });
  const [row] = result.structuredContent.blocks;
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.omitted, true);
  assert.equal(result.structuredContent.nextBlock, 2);
  assert.equal(row.block, 1);
  assert.equal(row.partial, true);
  assert.ok(row.text.includes(`直前 ${find} 直後`) && prose.includes(row.text) && row.text.isWellFormed());
  assert.match(textOf(result.content), /Block 1 \(partial\):/);
  assert.ok(textOf(result.content).includes(row.text));
  assert.ok(textOf(result.content).length <= 350 && JSON.stringify(result.structuredContent).length <= 350);
  const next = readReference(page, { find, startBlock: 2, maxChars: 350 });
  assert.deepEqual(next.structuredContent.blocks, [{ block: 2, text: `Another match: ${find}` }]);
  assert.equal(next.structuredContent.omitted, false);

  const longNeedle = "語".repeat(256);
  const tooTight = readReference(fixture([surrounding + longNeedle]), { find: longNeedle, maxChars: 256 });
  assert.equal(tooTight.isError, true);
  assert.deepEqual(tooTight.structuredContent.blocks, []);
  assert.match(textOf(tooTight.content), /No matching blocks fit/);
});

test("does not excerpt protected Markdown or unfiltered blocks that do not fit", () => {
  const find = "keyword";
  const prose = `${find} ${"Long paragraph. ".repeat(600)}`;
  for (const block of [
    `\`\`\`text\n${prose}\n\`\`\``,
    `    ${prose}`,
    `| Header | Value |\n| --- | --- |\n| Row | ${prose} |`,
    `[${find}](https://example.org/) ${prose}`,
    `${prose} [link][id]\n\n[id]: https://example.org/`,
    `${prose} https://example.org/`,
  ]) {
    const result = readReference(fixture([block]), { find, maxChars: 6000 });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.omitted, true);
    assert.deepEqual(result.structuredContent.blocks, []);
    assert.doesNotMatch(textOf(result.content), /keyword/);
  }
  const positioned = readReference(fixture([prose, "Following block."]), { maxChars: 6000 });
  assert.deepEqual(positioned.structuredContent.blocks, [{ block: 2, text: "Following block." }]);
});

test("Pi reads omitted provider text directly and from codemode with no additional MCP requests", { timeout: 10_000 }, async (t) => {
  const needle = "再参照の目印";
  const fence = "```text\nBefore the match.\n" + needle + "\n\n" + "After the match. ".repeat(24) + "\n```";
  const table = "| Label | Value |\n| --- | --- |\n| " + needle + " | " + "A longer table value. ".repeat(16) + "|";
  const proseNeedle = "長い段落の目印🙂";
  const filler = "Retained only filler. ".repeat(700);
  const excerpt = ["Short introduction.", filler + proseNeedle + filler, fence, table, "```md\nINCOMPLETE_FENCE_BODY"].join("\n\n");
  const requests: string[] = [];
  const { session, faux } = await piSession(t, ({ name }) => {
    const backend = name === BACKENDS.exa.server ? BACKENDS.exa : BACKENDS.parallel;
    return new StreamableHttpTransport({ url: backend.url, fetch: async (_url, options) => {
      const { id, method, params } = JSON.parse(String(options?.body));
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      requests.push(method);
      if (method === "initialize") return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" } });
      if (method === "tools/list") return reply({ tools: [{ name: backend.fetch, inputSchema: { type: "object" } }] });
      if (method !== "tools/call") return new Response(null, { status: 202 });
      assert.equal(params.arguments.full_content, false);
      return reply({
        structuredContent: { results: [{ url, excerpts: [excerpt], full_content: "全文にしかない語。UNSELECTED_FULL_BODY" }] },
        content: [{ type: "text", text: "UNRETURNED_MCP_TEXT" }],
      });
    } });
  }, (pi) => {
    createCodemodeExtension()(pi);
    pi.on("tool_call", (event) => {
      if (event.toolName === "web_read" && event.input.find === "denied") return { block: true, reason: "Read denied by test policy" };
    });
  }, { tools: ["web_fetch", "web_read", "codemode"], persistSession: true });

  let ref: string | undefined;
  t.after(session.subscribe((event) => {
    if (event.type === "tool_execution_end" && event.toolName === "web_fetch") {
      const data = record(event.result.structuredContent);
      if (typeof data?.ref === "string") ref = data.ref;
      assert.ok(JSON.stringify(data).length <= 350);
    }
  }));
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("web_fetch", { url, provider: "parallel", objective: "Short introduction", maxChars: 350 })),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Fetch a long mock page");
  assert.ok(ref);
  const preview = session.messages.findLast((message) => message.role === "toolResult");
  assert.ok(preview && !preview.isError);
  assert.ok(textOf(preview.content).includes(ref));
  assert.ok(textOf(preview.content).length <= 350);
  assert.doesNotMatch(textOf(preview.content), new RegExp(needle));
  const count = requests.length;
  assert.equal(requests.filter((method) => method === "tools/call").length, 1);

  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("web_read", { ref, find: needle, maxChars: 1400 })),
    fauxAssistantMessage(fauxToolCall("codemode", { code: `
      const ref = ${JSON.stringify(ref)};
      const page = await tools.web_read({ ref, find: ${JSON.stringify(needle)} });
      const absent = await tools.web_read({ ref, find: "全文にしかない語" });
      const { blocks: [passage] } = await tools.web_read({ ref, find: ${JSON.stringify(proseNeedle)}, maxChars: 350 });
      const partial = passage?.partial === true && passage.text.includes(${JSON.stringify(proseNeedle)});
      const blocked = await tools.web_read({ ref, find: "denied" }).then(() => false, e => e.message.includes("Read denied"));
      return { from: page.url, source: page.source, excerpt: page.excerpt, found: page.blocks.map(({ block }) => block), absent: absent.blocks.length, partial, blocked };
    ` })),
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Read retained sections without refetching");
  assert.equal(requests.length, count);
  const [read, script] = session.messages.filter((message) => message.role === "toolResult").slice(-2);
  assert.ok(!read.isError && textOf(read.content).includes(fence) && textOf(read.content).includes(table));
  assert.equal(script.isError, false);
  assert.deepEqual(JSON.parse(textOf(script.content).trim().split("\n").at(-1)!), {
    from: url, source: "parallel", excerpt: true, found: [3, 4], absent: 0, partial: true, blocked: true,
  });
  assert.ok(session.sessionFile);
  const history = readFileSync(session.sessionFile, "utf8");
  assert.doesNotMatch(history, /Retained only filler|INCOMPLETE_FENCE_BODY|UNRETURNED_MCP_TEXT|UNSELECTED_FULL_BODY|"structuredContent":/);
  assert.equal(history.match(/Before the match\./g)?.length, 1);

  await session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
  await session.extensionRunner.emit({ type: "session_start", reason: "new" });
  faux.setResponses([fauxAssistantMessage(fauxToolCall("web_read", { ref })), fauxAssistantMessage("Done")]);
  await session.prompt("The previous session's reference cannot be opened");
  const expired = session.messages.findLast((message) => message.role === "toolResult");
  assert.ok(expired?.isError);
  assert.match(textOf(expired.content), /another or closed session/);
  assert.equal(requests.filter((method) => method === "tools/call").length, 1);
});
