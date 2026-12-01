import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Container, replaceControlCharacters, stripTerminalSequences, Text, TruncatedText } from "@earendil-works/pi-tui";
import { httpUrl, record, textOf } from "./providers.ts";
import type { WebDetails } from "./web.ts";

function line(text: string, expanded: boolean) {
  return expanded ? new Text(text, 0, 0) : new TruncatedText(text);
}

export function webRenderers(name: "web_search" | "web_fetch"): ToolRenderers {
  return {
    renderCall(args, theme, { expanded }) {
      const title = theme.fg("toolTitle", theme.bold(name));
      const input = record(args);
      const url = name === "web_fetch" ? httpUrl(input?.url) : undefined;
      const query = name === "web_search" && typeof input?.query === "string" ? input.query : "";
      // A URL's query string or fragment can carry credentials.
      const target = url ? url.origin + url.pathname : replaceControlCharacters(stripTerminalSequences(query)).trim();
      return line(target ? `${title} ${theme.fg("accent", target)}` : title, expanded);
    },
    renderResult(result, { expanded, isPartial }, theme, { args, isError, durationMs }) {
      const details = result.details as WebDetails | undefined;
      const view = new Container();
      if (isPartial) {
        if (details && "running" in details) {
          const status = `Trying ${details.running.join(" + ")}${details.after ? ` after ${details.after}` : ""}`;
          view.addChild(line(theme.fg(details.after ? "warning" : "muted", status), expanded));
        }
        return view;
      }

      const text = textOf(result.content);
      const summary = details && "outcomes" in details ? details : undefined;
      const outcomes = summary?.outcomes ?? [];
      const sources = outcomes.filter(({ error }) => !error);
      const all = record(args)?.provider === "all";
      const issues = outcomes.flatMap(({ provider, error, note }, i) => {
        const switchingTo = error && i === 0 && !all ? outcomes[1]?.provider : undefined;
        return error || note ? [`${provider}: ${error ?? note}${switchingTo ? ` → ${switchingTo}` : ""}`] : [];
      });
      if (summary?.outputProblem) issues.unshift(summary.outputProblem);
      const status = isError ? theme.fg("error", "Failed")
        : issues.length ? theme.fg("warning", "Partial success") : theme.fg("success", "Success");
      const providers = (sources.length ? sources : outcomes).map(({ provider }) => provider).join(" + ");
      const time = durationMs === undefined ? undefined : durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1)}s`;
      const count = name === "web_search" && summary ? `Hits: ${summary.count}` : undefined;
      const metrics = [providers, count, time, `${text.length} chars`, summary?.omitted ? "omitted" : undefined].filter(Boolean);
      view.addChild(line(`${status} · ${theme.fg("muted", metrics.join(" · "))}`, expanded));
      if (issues.length) view.addChild(line(theme.fg(isError ? "error" : "warning", issues.join(" · ")), expanded));
      if (expanded && text) {
        const safeText = stripTerminalSequences(text).split("\n").map(replaceControlCharacters).join("\n");
        view.addChild(new Text(`\n${theme.fg("toolOutput", safeText)}`, 0, 0));
      }
      return view;
    },
  };
}
