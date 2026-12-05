import type { AgentToolUpdateCallback, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { render } from "./output.ts";
import { httpUrl, normalize, type Normalized, PROVIDERS, type Provider, record, textOf, toolName } from "./providers.ts";
import type { OfferRetention } from "./references.ts";

export const SEARCH_CHARS = 4000;
export const FETCH_CHARS = 6000;
const SEARCH_LIMIT = 5;

type Selection = Provider | "auto";
export type SearchInput = { query: string; objective?: string; limit?: number; provider?: Selection | "all" };
export type FetchInput = { url: string; objective?: string; maxChars?: number; provider?: Selection };
type Request = (SearchInput & { kind: "search" }) | (FetchInput & { kind: "fetch" });
type Attempt = Normalized & { provider: Provider; stop?: boolean };
export type WebDetails = ReturnType<typeof render>["details"] | { running: readonly Provider[]; after?: string };

function pdf(request: Request) {
  return request.kind === "fetch" && httpUrl(request.url)?.pathname.toLowerCase().endsWith(".pdf");
}

export function targets(request: Request): readonly Provider[] {
  if (request.provider === "all") return PROVIDERS;
  if (request.provider && request.provider !== "auto") return [request.provider];
  if (pdf(request) || (request.kind === "fetch" && request.objective?.trim())) return ["parallel", "exa"];
  return PROVIDERS;
}

function excerpts(request: Request) {
  return request.kind === "search" || !!request.objective || !!pdf(request);
}

function args(request: Request, provider: Provider) {
  const objective = request.objective;
  if (request.kind === "search") {
    return provider === "exa"
      ? { query: request.query, objective: objective ?? request.query, numResults: request.limit ?? SEARCH_LIMIT }
      : { objective: objective ?? request.query, search_queries: [request.query] };
  }
  return provider === "exa"
    ? { urls: [request.url], maxCharacters: FETCH_CHARS }
    : { urls: [request.url], ...(objective ? { objective } : {}), full_content: !excerpts(request) };
}

function retryAt(message: string): number | undefined {
  const value = /^Retry-After:[ \t]*([^\r\n]+)$/im.exec(message)?.[1].trim();
  if (!value) return;
  const time = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
  if (Number.isFinite(time) && Math.abs(time) <= 8.64e15) return time;
}

function isRateLimit(message: string) {
  return /^(?:MCP HTTP request failed with status 429\b|web_\w+_exa error \(429\))/i.test(message) ||
    /\b(?:rate[ _-]limit(?:ed|ing)?|too many requests)\b/i.test(message);
}

export function createWebTools() {
  let task = 0;
  const rateLimits = new Map<Provider, { task: number; until?: number }>();
  const rateMessage = (until?: number) => until !== undefined && until > Date.now()
    ? `rate limited (429; retry after ${new Date(until).toISOString()})` : "rate limited (429; skipped for this task)";

  return {
    startTask() { task++; },
    async execute(request: Request, executeTool: ExtensionToolContext["executeTool"], signal?: AbortSignal,
      { timeoutMs, onUpdate, offerRetention }: { timeoutMs?: number; onUpdate?: AgentToolUpdateCallback<WebDetails>; offerRetention?: OfferRetention } = {}) {
      request = { ...request, objective: request.objective?.trim() || undefined };
      if (request.kind === "search" && !request.query.trim()) throw new Error("A non-blank search query is required.");
      if (request.kind === "fetch" && !httpUrl(request.url)) throw new Error("A public HTTP(S) URL without credentials is required.");
      const limit = request.kind === "search" ? request.limit ?? SEARCH_LIMIT : 1;
      const maxChars = request.kind === "search" ? SEARCH_CHARS : request.maxChars ?? FETCH_CHARS;
      const providers = targets(request);
      const deadline = AbortSignal.timeout(timeoutMs ?? (request.kind === "search" ? 10_000 : pdf(request) ? 60_000 : 30_000));
      const callSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;

      const attempt = async (provider: Provider): Promise<Attempt> => {
        const timedOut = { provider, error: "timed out" };
        signal?.throwIfAborted();
        if (deadline.aborted) return timedOut;
        const rate = rateLimits.get(provider);
        if (rate && (rate.task === task || (rate.until ?? 0) > Date.now())) return { provider, error: rateMessage(rate.until) };

        const name = toolName(provider, request.kind);
        // Pi puts the MCP CallToolResult inside the agent tool result's structuredContent.
        const outcome = await executeTool(name, args(request, provider), { signal: callSignal }).catch((error: unknown) => ({
          isError: true, durationMs: 0,
          result: { structuredContent: undefined, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] },
        }));
        signal?.throwIfAborted();
        if (deadline.aborted) return timedOut;
        const raw = record(outcome.result.structuredContent);
        if (outcome.isError || raw?.isError === true) {
          const message = textOf(raw?.content ?? outcome.result.content);
          if (message === `Tool ${name} not found`) return { provider, error: "MCP tool unavailable (check /mcp)" };
          // A preflight failure may be a permission denial. Do not send the input elsewhere.
          if (outcome.durationMs === undefined && raw?.isError !== true) return { provider, error: "MCP tool call rejected by Pi", stop: true };
          if (isRateLimit(message)) {
            const until = Math.max(retryAt(message) ?? 0, rateLimits.get(provider)?.until ?? 0) || undefined;
            rateLimits.set(provider, { task, until });
            return { provider, error: rateMessage(until) };
          }
          if (/\btimed? out\b|\btimeout\b/i.test(message)) return timedOut;
          const status = /^MCP HTTP request failed with status (\d{3})\b/.exec(message)?.[1];
          return { provider, error: raw?.isError === true ? "MCP tool returned an error" : status ? `MCP request failed (HTTP ${status})` : "MCP call failed" };
        }
        return { provider, ...normalize(raw, provider, request.kind, excerpts(request)) };
      };

      const all = request.provider === "all";
      onUpdate?.({ content: [], details: { running: all ? providers : [providers[0]] } });
      const results = all ? await Promise.all(providers.map(attempt)) : [await attempt(providers[0])];
      const first = results[0];
      if (!all && providers.length > 1 && "error" in first && !first.stop && !deadline.aborted) {
        onUpdate?.({ content: [], details: { running: [providers[1]], after: `${first.provider}: ${first.error}` } });
        const fallback = await attempt(providers[1]);
        if (request.kind === "fetch" && request.objective && fallback.provider === "exa" && "pages" in fallback) {
          const warning = "may not match the objective";
          fallback.note = fallback.note ? `${fallback.note}; ${warning}` : warning;
        }
        results.push(fallback);
      }
      const focus = request.objective ?? (request.kind === "search" ? request.query : undefined);
      return render(results, limit, maxChars, request.kind, focus, offerRetention);
    },
  };
}
