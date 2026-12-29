import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { render } from "../../src/output.ts";

const paths = fc.array(fc.constantFrom("a", "a/", "a#x", "a?q=1", "A", "b", "c"), { maxLength: 10 });
const input = fc.record({ exa: paths, parallel: paths, limit: fc.integer({ min: 1, max: 20 }) });

oracleProperty({
  id: "search-merge",
  owns: ["src/output.ts"],
  law: {
    statement: "Rank first, Exa first on ties. Keep the first hit per exact URL before applying the limit.",
    authority: "README.md and the all-provider test in test/web.test.ts",
    limits: "Normalized pages with short metadata. No network, excerpt clipping or provider errors.",
  },
  histories: {
    arbitrary: input,
    runs: 100,
    fixedSeeds: [42],
    fixed: [
      { name: "duplicates do not consume slots", history: { exa: ["a", "a", "b"], parallel: ["a", "a/", "c"], limit: 2 } },
      { name: "higher rank wins across providers", history: { exa: ["a", "b"], parallel: ["b"], limit: 2 } },
    ],
  },
  model({ exa, parallel, limit }) {
    // Order distinct paths by their earliest rank in either list.
    const hits = [...new Set([...exa, ...parallel])].map((path) => {
      const e = exa.includes(path) ? exa.indexOf(path) : Infinity;
      const p = parallel.includes(path) ? parallel.indexOf(path) : Infinity;
      const source = e <= p ? "exa" : "parallel";
      const rank = Math.min(e, p);
      return { rank, url: "https://example.org/" + path, source, title: source + rank };
    });
    hits.sort((a, b) => a.rank - b.rank || Number(a.source === "parallel") - Number(b.source === "parallel"));
    const results = hits.slice(0, limit).map(({ url, source, title }) => ({ url, source, title }));
    return { results, omitted: hits.length > limit, isError: !hits.length };
  },
  driver({ exa, parallel, limit }, observe) {
    const attempts = (["exa", "parallel"] as const).map((provider) => ({
      provider,
      pages: (provider === "exa" ? exa : parallel).map((path, index) => ({
        url: `https://example.org/${path}`, title: `${provider}${index}`, body: [],
      })),
    }));
    let output;
    try {
      output = render(attempts, limit, 4000, "search").structuredContent;
    } catch (error) {
      observe("search", { error: String(error) });
      return;
    }
    observe("search", {
      results: "results" in output ? output.results : undefined,
      omitted: output.omitted,
      isError: output.isError,
    });
  },
  check(_, trace, expected) {
    return differs("search", "search-merge", trace[0]?.value, expected) ?? pass;
  },
});
