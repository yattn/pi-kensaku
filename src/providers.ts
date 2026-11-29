export const PROVIDERS = ["exa", "parallel"] as const;
export type Provider = typeof PROVIDERS[number];
export type Operation = "search" | "fetch";

export const BACKENDS = {
  exa: { server: "kensaku_exa", url: "https://mcp.exa.ai/mcp", search: "web_search_exa", fetch: "web_fetch_exa" },
  parallel: { server: "kensaku_parallel", url: "https://mcp.parallel.ai/mcp", search: "web_search", fetch: "web_fetch" },
} as const;

export function toolName(provider: Provider, kind: Operation) {
  const backend = BACKENDS[provider];
  return `mcp__${backend.server}__${backend[kind]}`;
}

export function httpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || !/^https?:\/\/[^/]/i.test(value) || /[\s\\]/.test(value)) return;
  const url = URL.parse(value);
  if (url && (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) return url;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function textOf(content: unknown): string {
  return Array.isArray(content) ? content.flatMap((value) => {
    const block = record(value);
    return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
  }).join("\n") : "";
}

export interface Page {
  url: string;
  title?: string;
  publishedAt?: string;
  acquiredAt?: string;
  author?: string;
  excerpt?: true;
  body: string[];
}

export type Normalized = { pages: Page[]; note?: string } | { error: string };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => text(item) !== undefined) : [];
}

function jsonResult(data: unknown, provider: Provider, kind: Operation, preferExcerpts: boolean): Normalized | undefined {
  const payload = record(data);
  if (!Array.isArray(payload?.results)) return;
  const pages: Page[] = [];
  let malformed = false;
  let missingBody = false;
  for (const item of payload.results) {
    const row = record(item);
    const url = text(row?.url)?.trim();
    if (!row || !url || !httpUrl(url)) {
      malformed = true;
      continue;
    }
    const excerpts = texts(provider === "exa" ? row.highlights : row.excerpts);
    const full = text(provider === "exa" ? row.text : row.full_content);
    const body = full && (!preferExcerpts || excerpts.length === 0) ? [full] : excerpts;
    if (body.length === 0) {
      missingBody = true;
      if (kind === "fetch") continue;
    }
    pages.push({
      url, title: text(row.title), author: text(row.author),
      publishedAt: text(provider === "exa" ? row.publishedDate : row.publish_date),
      acquiredAt: text(row.acquired_at),
      excerpt: kind === "fetch" && body === excerpts ? true : undefined,
      body,
    });
  }
  const errors = Array.isArray(payload.errors) ? payload.errors : [];
  if (pages.length === 0) {
    if (errors.length) {
      const status = record(errors[0])?.http_status_code;
      const detail = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? ` (page HTTP ${status})` : "";
      return { error: `extraction failed${detail}` };
    }
    return { error: malformed ? "malformed response" : "empty result" };
  }
  if (malformed || errors.length) return { pages, note: "partial response (invalid or failed results)" };
  if (missingBody) return { pages, note: "some results had no text" };
  if (Array.isArray(payload.notices) && payload.notices.length) return { pages, note: "provider returned a notice" };
  return { pages };
}

function exaText(value: string, kind: Operation): Normalized {
  // Exa separates search hits with a rule and prefixes fetched pages with a heading.
  const content = value.replace(/^(?:Note: [^\n]*\n)+\n/, "");
  if (kind === "fetch") {
    if (/^No content found(?:[ .]|$)/.test(content)) return { error: "empty result" };
    const result = /^# ([^\n]*)\nURL: ([^\n]+)(?:\nPublished: ([^\n]*))?(?:\nAuthor: ([^\n]*))?(?:\n\n([\s\S]*))?$/.exec(content);
    if (!result || !httpUrl(result[2])) return { error: "malformed response" };
    const body = text(result[5]);
    if (!body) return { error: "empty result" };
    return { pages: [{
      url: result[2].trim(), title: result[1] === "(no title)" ? undefined : text(result[1]),
      publishedAt: text(result[3]), author: text(result[4]), body: [body],
    }] };
  }

  if (/^No search results found[. ]/.test(content)) return { error: "empty result" };
  const pages: Page[] = [];
  let malformed = false;
  for (const part of content.split(/\n\n---\n\n(?=Title: )/)) {
    const result = /^Title: ([^\n]*)\nURL: ([^\n]+)\nPublished: ([^\n]*)\nAuthor: ([^\n]*)(?:\n(?:Highlights:\n|Text: )([\s\S]*))?$/.exec(part.trimEnd());
    if (!result || !httpUrl(result[2])) {
      malformed = true;
      continue;
    }
    const metadata = (value: string) => value === "N/A" ? undefined : text(value);
    const body = text(result[5]);
    pages.push({ url: result[2].trim(), title: metadata(result[1]), publishedAt: metadata(result[3]), author: metadata(result[4]), body: body ? [body] : [] });
  }
  if (!pages.length) return { error: "malformed response" };
  if (malformed) return { pages, note: "partial response (invalid results)" };
  if (pages.some((page) => page.body.length === 0)) return { pages, note: "some results had no text" };
  return content === value ? { pages } : { pages, note: "provider returned a notice" };
}

export function normalize(raw: unknown, provider: Provider, kind: Operation, preferExcerpts: boolean): Normalized {
  const result = record(raw);
  if (!result) return { error: "malformed response" };
  const structured = jsonResult(result.structuredContent, provider, kind, preferExcerpts);
  if (structured) return structured;
  const value = textOf(result.content).replaceAll("\r\n", "\n").trimEnd();
  if (!value) {
    return { error: Array.isArray(result.content) && result.content.length === 0 && result.structuredContent === undefined
      ? "empty result" : "malformed response" };
  }
  if (provider === "exa" && !value.trimStart().startsWith("{")) return exaText(value, kind);
  try {
    return jsonResult(JSON.parse(value), provider, kind, preferExcerpts) ?? { error: "malformed response" };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { error: "malformed response" };
  }
}
