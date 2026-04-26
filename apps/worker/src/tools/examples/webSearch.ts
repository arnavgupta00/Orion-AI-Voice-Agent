/**
 * web_search — general web search via Brave Search API.
 *
 * Brave Search free tier: 2000 queries / month, no credit card required.
 * Sign up at https://brave.com/search/api/ → grab a "Free AI" key
 * → `wrangler secret put BRAVE_SEARCH_API_KEY`
 *
 * If no key is configured the tool returns a clear "not configured" error
 * so the LLM falls back to Wikipedia / news / api_caller.
 */
import type { Tool } from "../Tool.js";

const BRAVE_BASE = "https://api.search.brave.com/res/v1/web/search";
const MAX_RESULTS = 3;

interface BraveResult {
  title: string;
  description?: string;
  url: string;
}
interface BraveResponse {
  web?: { results?: BraveResult[] };
}

export function createWebSearchTool(apiKey: string | undefined): Tool {
  return {
    definition: {
      name: "web_search",
      description:
        "Search the web for any topic. Returns the top 3 result titles and snippets. " +
        "Use this when you need current information that Wikipedia or news feeds might not cover. " +
        "Pass a clear, concise search query — just keywords, no full sentences.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: 'Search query, e.g. "Mitski Bully album 2025" or "latest SpaceX launch".',
          },
        },
        required: ["query"],
      },
      risk: "external",
      requiresConfirmation: false,
    },

    async execute(args) {
      const query = (args as { query?: string }).query?.trim();
      if (!query) return { ok: false, error: "Missing 'query' argument." };

      if (!apiKey) {
        return {
          ok: false,
          error:
            "web_search is not configured (no BRAVE_SEARCH_API_KEY). " +
            "Use api_caller with Wikipedia or Google News RSS instead.",
        };
      }

      const url = `${BRAVE_BASE}?q=${encodeURIComponent(query)}&count=${MAX_RESULTS}&safesearch=moderate`;

      let resp: Response;
      try {
        resp = await fetch(url, {
          headers: {
            Accept: "application/json",
            "Accept-Encoding": "gzip",
            "X-Subscription-Token": apiKey,
          },
          signal: AbortSignal.timeout(15_000),
        });
      } catch (e) {
        return { ok: false, error: `Network error: ${e instanceof Error ? e.message : String(e)}` };
      }

      if (!resp.ok) {
        return { ok: false, error: `Brave Search returned ${resp.status} ${resp.statusText}` };
      }

      let data: BraveResponse;
      try {
        data = (await resp.json()) as BraveResponse;
      } catch {
        return { ok: false, error: "Could not parse Brave Search response." };
      }

      const results = data.web?.results ?? [];
      if (results.length === 0) {
        return { ok: true, results: [], summary: "No results found." };
      }

      const snippets = results.map((r) => ({
        title: r.title,
        snippet: r.description ?? "",
        url: r.url,
      }));

      // Build a compact plain-text summary for the LLM (avoids it having to
      // parse JSON structure — just read the lines and synthesise an answer).
      const summary = snippets
        .map((s, i) => `${i + 1}. ${s.title}: ${s.snippet}`)
        .join("\n");

      return { ok: true, results: snippets, summary };
    },
  };
}
