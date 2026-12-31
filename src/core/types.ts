/**
 * searchmesh-mcp 核心领域契约类型与默认常量。
 */
import type { z } from "zod";

export type ProviderKind = "search" | "fetch";

export type ProviderOptionsMap = Record<string, Record<string, unknown>>;

export type ProviderExtrasMap = Record<string, Record<string, unknown>>;

export interface ProviderCapabilities {
  readonly options?: readonly string[];
  readonly extras?: readonly string[];
  readonly defaults?: readonly string[];
}

export type CostTier = "free_key" | "free_keyless" | "pay_per_use";

export type RouteMode = "fallback" | "fuse" | "free";

export type FetchRouteMode = "fallback" | "free";

export type CircuitState = "closed" | "open" | "half_open";

export type DegradationReason =
  | "missing_key"
  | "timeout"
  | "rate_limited"
  | "circuit_open"
  | "empty_results"
  | "http_error"
  | "blocked_url"
  | "network_error"
  | "invalid_response"
  | "skipped_paid";

export interface DegradationEntry {
  provider: string;
  reason: DegradationReason;
  detail?: string;
}

export const FRESHNESS_VALUES = ["day", "week", "month", "year"] as const;
export type Freshness = (typeof FRESHNESS_VALUES)[number];

export interface ProxyConfig {
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly noProxy?: string;
}

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupAddress[]>;

export type FetchLike = typeof globalThis.fetch;

export type Clock = () => number;

export interface SearchMeshConfig {
  readonly exaApiKey?: string;
  readonly tavilyApiKey?: string;
  readonly braveApiKey?: string;
  readonly deepseekApiKey?: string;
  readonly firecrawlApiKey?: string;
  readonly jinaApiKey?: string;
  readonly searxngBaseUrl?: string;
  readonly proxy?: ProxyConfig;
  readonly searchOrder: readonly string[];
  readonly fetchOrder: readonly string[];
  readonly requestTimeoutMs: number;
  readonly fuseMaxProviders: number;
  readonly cacheTtlMs: number;
  readonly cacheMaxEntries: number;
  readonly maxFetchBytes: number;
  /** 所有非空 API Key 去重列表，仅供错误与日志脱敏使用。 */
  readonly secrets: readonly string[];
}

export interface ProviderContext {
  config: SearchMeshConfig;
  fetch: FetchLike;
  signal: AbortSignal;
  maxBytes: number;
  now?: Clock;
}

export interface ProviderSearchInput {
  query: string;
  maxResults: number;
  freshness?: Freshness;
  includeDomains?: string[];
  excludeDomains?: string[];
  options?: Record<string, unknown>;
}

export interface ProviderSearchItem {
  title: string;
  url: string;
  snippet: string;
  score?: number;
  publishedAt?: string;
}

export interface ProviderSearchBatchResult {
  items: ProviderSearchItem[];
  extras?: Record<string, unknown>;
}

export type SearchResultItem = ProviderSearchItem & { provider: string };

export type SearchInput = ProviderSearchInput & {
  mode: RouteMode;
  providers?: string[];
  providerOptions?: ProviderOptionsMap;
};

export interface SearchOutput {
  results: SearchResultItem[];
  usedProviders: string[];
  degraded: DegradationEntry[];
  cacheHit: boolean;
  providerExtras?: ProviderExtrasMap;
}

export interface ProviderFetchInput {
  url: string;
  format: "markdown" | "text";
  maxChars: number;
  options?: Record<string, unknown>;
}

export interface ProviderFetchResult {
  url: string;
  finalUrl: string;
  title: string;
  content: string;
  extras?: Record<string, unknown>;
}

export type FetchInput = ProviderFetchInput & {
  mode: FetchRouteMode;
  providers?: string[];
  providerOptions?: ProviderOptionsMap;
};

export interface FetchOutput {
  url: string;
  finalUrl: string;
  title: string;
  content: string;
  truncated: boolean;
  usedProviders: string[];
  degraded: DegradationEntry[];
  cacheHit: boolean;
  providerExtras?: ProviderExtrasMap;
}

export interface ProviderStatus {
  id: string;
  kind: ProviderKind;
  costTier: CostTier;
  configured: boolean;
  available: boolean;
  circuitState: CircuitState;
  rateLimitQps: number;
  priority: number;
  capabilities?: ProviderCapabilities;
}

export const MAX_PROVIDER_EXTRAS_BYTES = 65_536;
export const MAX_PROVIDER_TIMEOUT_MS = 120_000;

export interface ProviderPolicy {
  readonly timeoutMs?: number;
  readonly maxExtrasBytes?: number;
}

export interface SearchProvider {
  readonly id: string;
  readonly kind: "search";
  readonly costTier: CostTier;
  readonly defaultRateLimitQps: number;
  readonly optionsSchema?: z.ZodType<Record<string, unknown>>;
  readonly capabilities?: ProviderCapabilities;
  resolvePolicy?(input: ProviderSearchInput, config: SearchMeshConfig): ProviderPolicy;
  getRateLimitQps?(config: SearchMeshConfig): number;
  isConfigured(config: SearchMeshConfig): boolean;
  search(input: ProviderSearchInput, ctx: ProviderContext):  Promise<ProviderSearchBatchResult>;
}

export interface FetchProvider {
  readonly id: string;
  readonly kind: "fetch";
  readonly costTier: CostTier;
  readonly defaultRateLimitQps: number;
  readonly optionsSchema?: z.ZodType<Record<string, unknown>>;
  readonly capabilities?: ProviderCapabilities;
  resolvePolicy?(input: ProviderFetchInput, config: SearchMeshConfig): ProviderPolicy;
  getRateLimitQps?(config: SearchMeshConfig): number;
  isConfigured(config: SearchMeshConfig): boolean;
  fetch(input: ProviderFetchInput, ctx: ProviderContext): Promise<ProviderFetchResult>;
}

export const DEFAULT_SEARCH_ORDER = [
  "exa",
  "tavily",
  "brave",
  "deepseek",
  "searxng",
  "duckduckgo",
] as const;

export const DEFAULT_FETCH_ORDER = [
  "firecrawl",
  "jina",
  "deepseek",
  "readability",
] as const;

export const DEFAULT_CONFIG_VALUES = {
  requestTimeoutMs: 10_000,
  fuseMaxProviders: 2,
  cacheTtlMs: 300_000,
  cacheMaxEntries: 200,
  maxFetchBytes: 5_242_880,
} as const;
