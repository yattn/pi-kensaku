import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, stripTerminalSequences, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { render } from "../src/output.ts";
import { createReferences } from "../src/references.ts";
import { webRenderers } from "../src/renderers.ts";

initTheme("dark", false);

function tool(name: "web_search" | "web_fetch", args: object) {
  return new ToolExecutionComponent(name, "web", args, undefined, webRenderers(name), new TuiMainScreen(new ProcessTerminal()), process.cwd());
}

function screen(row: ToolExecutionComponent, width = 90) {
  const lines = row.render(width);
  assert.ok(lines.every((line) => visibleWidth(line) <= width));
  return lines.map((line) => stripTerminalSequences(line).trim()).filter(Boolean);
}

test("search shows the selected provider, then a compact summary and bounded output on expansion", () => {
  const row = tool("web_search", { query: "検索🙂\x1b[2J\n参考資料".repeat(10) });
  row.updateResult({ content: [], details: { running: ["exa"] }, isError: false }, true);
  const pending = screen(row, 28);
  assert.match(pending[0], /^web_search 検索🙂 参考/);
  assert.equal(pending[1], "Trying exa");
  assert.equal(pending.length, 2);
  assert.doesNotMatch(row.render(28).join("\n"), /\x1b\[2J/);

  const result = render([{ provider: "exa", pages: [
    { url: "https://example.org/", body: ["An excerpt\x1b[2J."] },
    { url: "https://example.org/omitted", body: ["Another result"] },
  ] }], 1, 4000, "search");
  row.updateResult({ ...result, durationMs: 1200 });
  const collapsed = screen(row);
  assert.equal(collapsed.length, 2);
  assert.equal(collapsed[1], `Success · exa · Hits: 1 · 1.2s · ${result.content[0].text.length} chars · omitted`);
  assert.doesNotMatch(collapsed.join("\n"), /An excerpt/);
  row.setExpanded(true);
  const expanded = screen(row, 45).join("\n");
  assert.match(expanded, /An excerpt\./);
  assert.match(expanded, /Some results or text omitted/);
  assert.doesNotMatch(row.render(45).join("\n"), /\x1b\[2J/);
});

test("fetch shows switching, partial success, and failure without echoing URL credentials in its header", () => {
  const row = tool("web_fetch", { url: "https://example.org/page?access_token=secret#key", objective: "Find the heading" });
  row.updateResult({ content: [], details: { running: ["exa"], after: "parallel: rate limited (429)" }, isError: false }, true);
  assert.deepEqual(screen(row), ["web_fetch https://example.org/page", "Trying exa after parallel: rate limited (429)"]);

  const fallback = render([
    { provider: "parallel", error: "rate limited (429)" },
    { provider: "exa", pages: [{ url: "https://example.org/page", body: ["Page text"] }] },
  ], 1, 6000, "fetch");
  row.updateResult({ ...fallback, durationMs: 600 });
  const complete = screen(row);
  assert.equal(complete.length, 3);
  assert.match(complete[1], /^Partial success · exa · 600ms · \d+ chars$/);
  assert.equal(complete[2], "parallel: rate limited (429) → exa");

  const failed = render([{ provider: "exa", error: "timed out" }], 1, 6000, "fetch");
  row.updateResult(failed);
  assert.match(screen(row)[1], /^Failed · exa · \d+ chars$/);
  assert.equal(screen(row)[2], "exa: timed out");
  assert.doesNotMatch(screen(tool("web_fetch", { url: "https://user:password@example.org/" })).join("\n"), /user|password/);
});

test("fetch keeps its failure status and shows an available reference on expansion", () => {
  const url = "https://example.org/page";
  const row = tool("web_fetch", { url });
  const result = render([{ provider: "exa", pages: [{ url, body: ["Long paragraph. ".repeat(100)] }] }], 1, 256, "fetch", undefined, createReferences().offer);
  row.updateResult(result);
  const collapsed = screen(row);
  assert.match(collapsed[1], /^Failed · exa · \d+ chars · omitted$/);
  assert.equal(collapsed[2], "No page text returned.");
  assert.doesNotMatch(collapsed.join("\n"), /Ref:/);
  row.setExpanded(true);
  const expanded = screen(row).join("\n");
  assert.match(expanded, /Ref: [A-Za-z0-9_-]+\.1/);
  assert.doesNotMatch(expanded, /Long paragraph/);
});
