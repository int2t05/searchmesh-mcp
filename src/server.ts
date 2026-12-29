/**
 * MCP Server 薄壳：仅负责工具 schema 校验、snake_case 响应序列化与异常脱敏，核心逻辑收拢在 SearchMesh。
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { loadConfig } from "./core/config.js";
import { SearchMesh, type SearchMeshOptions } from "./core/mesh.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "./core/meta.js";
import { createProxyFetch } from "./core/proxy.js";
import type { ProviderRegistry } from "./core/registry.js";
import { assertSafePublicUrl } from "./core/ssrf.js";
import {
  FRESHNESS_VALUES,
  type Clock,
  type DegradationEntry,
  type DnsLookupFn,
  type FetchInput,
  type FetchLike,
  type ProviderOptionsMap,
  type SearchInput,
} from "./core/types.js";
import { createDefaultRegistry } from "./providers/index.js";

export { PACKAGE_NAME };

export interface CreateSearchMeshOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: FetchLike;
  now?: Clock;
  registry?: ProviderRegistry;
  lookup?: DnsLookupFn;
}

const WEB_SEARCH_INPUT_SCHEMA = {
  query: z.string().trim().min(1).describe("Search query string."),
  max_results: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(5)
    .describe("Maximum number of results to return (1-20)."),
  mode: z
    .enum(["fallback", "fuse", "free"])
    .default("fallback")
    .describe(
      "Routing mode: fallback (serial priority), fuse (parallel RRF merge), or free (exclude pay_per_use providers).",
    ),
  freshness: z
    .enum(FRESHNESS_VALUES)
    .optional()
    .describe("Optional recency filter."),
  include_domains: z
    .array(z.string().trim().min(1))
    .optional()
    .describe("Optional list of domains to include."),
  exclude_domains: z
    .array(z.string().trim().min(1))
    .optional()
    .describe("Optional list of domains to exclude."),
};

const WEB_FETCH_INPUT_SCHEMA = {
  url: z.string().trim().min(1).describe("Target HTTP or HTTPS URL to fetch."),
  format: z
    .enum(["markdown", "text"])
    .default("markdown")
    .describe("Output format: markdown or text."),
  max_chars: z
    .number()
    .int()
    .min(100)
    .max(200_000)
    .default(20_000)
    .describe("Maximum number of characters to return (100-200000)."),
  mode: z
    .enum(["fallback", "free"])
    .default("fallback")
    .describe("Routing mode: fallback (serial priority) or free (exclude pay_per_use providers)."),
};

const PROVIDERS_STATUS_INPUT_SCHEMA = {
  kind: z.enum(["search", "fetch"]).optional().describe("Optional provider kind filter."),
};

const PROVIDERS_FIELD_SCHEMA = z
  .array(z.string().trim().min(1))
  .min(1)
  .optional()
  .describe(
    "Optional ordered list of provider IDs to restrict routing to (trimmed, lowercased, deduplicated). Unknown IDs fail validation.",
  );

function buildProviderOptionsInputSchema(
  schemas: Record<string, z.ZodType<Record<string, unknown>>>,
) {
  const shape: Record<string, z.ZodType<Record<string, unknown> | undefined>> = {};
  for (const [id, schema] of Object.entries(schemas)) {
    shape[id] = schema.optional();
  }
  return z
    .object(shape)
    .strict()
    .optional()
    .describe(
      "Optional per-provider options namespaced by provider ID. Unknown provider IDs or option keys are rejected.",
    );
}

function extractProviderOptions(
  raw: Record<string, Record<string, unknown> | undefined> | undefined,
): ProviderOptionsMap | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const entries: ProviderOptionsMap = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (value !== undefined) {
      entries[key] = value;
    }
  }
  return Object.keys(entries).length > 0 ? entries : undefined;
}

function formatDegraded(entries: readonly DegradationEntry[]) {
  return entries.map((entry) => ({
    provider: entry.provider,
    reason: entry.reason,
    ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
  }));
}

function toJsonResult(payload: unknown, isError: boolean): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
  if (isError) {
    result.isError = true;
  }
  return result;
}

function toToolErrorResult(err: unknown, mesh: SearchMesh): CallToolResult {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = mesh.redactText(rawMessage);
  return toJsonResult({ error: message }, true);
}

export function createSearchMesh(options?: CreateSearchMeshOptions): SearchMesh {
  const config = loadConfig(options?.env);
  const registry =
    options?.registry ??
    createDefaultRegistry(options?.lookup !== undefined ? { lookup: options.lookup } : undefined);

  const proxyClient =
    options?.fetch === undefined && config.proxy !== undefined
      ? createProxyFetch(config.proxy)
      : undefined;

  const meshOptions: SearchMeshOptions = {
    config,
    registry,
    validateFetchUrl: async (url, signal) => {
      await assertSafePublicUrl(url, options?.lookup, signal);
    },
  };
  if (options?.fetch !== undefined) {
    meshOptions.fetch = options.fetch;
  } else if (proxyClient !== undefined) {
    meshOptions.fetch = proxyClient.fetch;
    meshOptions.close = () => proxyClient.close();
  }
  if (options?.now !== undefined) {
    meshOptions.now = options.now;
  }

  return new SearchMesh(meshOptions);
}

export function createMcpServer(mesh: SearchMesh): McpServer {
  const server = new McpServer({
    name: PACKAGE_NAME,
    version: PACKAGE_VERSION,
  });

  server.registerTool(
    "web_search",
    {
      description:
        "Search the web across configured providers with fallback routing, optional RRF fusion, free-only mode, provider scoping, and namespaced provider options.",
      inputSchema: {
        ...WEB_SEARCH_INPUT_SCHEMA,
        providers: PROVIDERS_FIELD_SCHEMA,
        provider_options: buildProviderOptionsInputSchema(mesh.getProviderOptionSchemas("search")),
      },
    },
    async (args, extra) => {
      try {
        const input: SearchInput = {
          query: args.query,
          maxResults: args.max_results,
          mode: args.mode,
        };
        if (args.freshness !== undefined) {
          input.freshness = args.freshness;
        }
        if (args.include_domains !== undefined) {
          input.includeDomains = args.include_domains;
        }
        if (args.exclude_domains !== undefined) {
          input.excludeDomains = args.exclude_domains;
        }
        if (args.providers !== undefined) {
          input.providers = args.providers;
        }
        const providerOptions = extractProviderOptions(args.provider_options);
        if (providerOptions !== undefined) {
          input.providerOptions = providerOptions;
        }

        const output = await mesh.search(input, extra.signal);
        const payload = {
          results: output.results.map((item) => ({
            title: item.title,
            url: item.url,
            snippet: item.snippet,
            provider: item.provider,
            ...(item.score !== undefined ? { score: item.score } : {}),
            ...(item.publishedAt !== undefined ? { published_at: item.publishedAt } : {}),
          })),
          used_providers: output.usedProviders,
          degraded: formatDegraded(output.degraded),
          cache_hit: output.cacheHit,
          ...(output.providerExtras !== undefined ? { provider_extras: output.providerExtras } : {}),
        };
        return toJsonResult(payload, output.usedProviders.length === 0);
      } catch (err) {
        return toToolErrorResult(err, mesh);
      }
    },
  );

  server.registerTool(
    "web_fetch",
    {
      description:
        "Fetch and extract readable content from a public HTTP/HTTPS URL with SSRF protection, provider fallback, provider scoping, and namespaced provider options.",
      inputSchema: {
        ...WEB_FETCH_INPUT_SCHEMA,
        providers: PROVIDERS_FIELD_SCHEMA,
        provider_options: buildProviderOptionsInputSchema(mesh.getProviderOptionSchemas("fetch")),
      },
    },
    async (args, extra) => {
      try {
        const input: FetchInput = {
          url: args.url,
          format: args.format,
          maxChars: args.max_chars,
          mode: args.mode,
        };
        if (args.providers !== undefined) {
          input.providers = args.providers;
        }
        const providerOptions = extractProviderOptions(args.provider_options);
        if (providerOptions !== undefined) {
          input.providerOptions = providerOptions;
        }

        const output = await mesh.fetch(input, extra.signal);
        const payload = {
          url: output.url,
          final_url: output.finalUrl,
          title: output.title,
          content: output.content,
          truncated: output.truncated,
          used_providers: output.usedProviders,
          degraded: formatDegraded(output.degraded),
          cache_hit: output.cacheHit,
          ...(output.providerExtras !== undefined ? { provider_extras: output.providerExtras } : {}),
        };
        return toJsonResult(payload, output.usedProviders.length === 0);
      } catch (err) {
        return toToolErrorResult(err, mesh);
      }
    },
  );

  server.registerTool(
    "providers_status",
    {
      description:
        "List configured search and fetch providers with priority order, cost tier, availability, circuit state, rate limit, and optional capabilities summary.",
      inputSchema: PROVIDERS_STATUS_INPUT_SCHEMA,
    },
    (args) => {
      try {
        const statuses = mesh.getProvidersStatus(args.kind);
        const payload = {
          providers: statuses.map((status) => ({
            id: status.id,
            kind: status.kind,
            cost_tier: status.costTier,
            configured: status.configured,
            available: status.available,
            circuit_state: status.circuitState,
            rate_limit_qps: status.rateLimitQps,
            priority: status.priority,
            ...(status.capabilities !== undefined ? { capabilities: status.capabilities } : {}),
          })),
        };
        return toJsonResult(payload, false);
      } catch (err) {
        return toToolErrorResult(err, mesh);
      }
    },
  );

  return server;
}
