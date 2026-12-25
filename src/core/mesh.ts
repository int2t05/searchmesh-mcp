/**
 * SearchMesh 聚合路由器：收拢缓存、限流、熔断、SSRF 入口校验、回退与 RRF 融合。
 */
import type { z } from "zod";
import { ProviderError, redactSecrets, toDegradationEntry } from "./errors.js";
import {
  DEFAULT_MAX_PROVIDER_EXTRAS_BYTES,
  canonicalizeProviderOptions,
  findForbiddenOptionKey,
  sanitizeProviderExtras,
} from "./extras.js";
import { fuseSearchResults } from "./fusion.js";
import { createTimeoutSignal, isPlainObject, readString } from "./http.js";
import type { ProviderRegistry } from "./registry.js";
import {
  CircuitBreaker,
  LruTtlCache,
  SlidingWindowRateLimiter,
} from "./resilience.js";
import type {
  Clock,
  DegradationEntry,
  FetchInput,
  FetchLike,
  FetchOutput,
  FetchProvider,
  FetchRouteMode,
  ProviderCapabilities,
  ProviderContext,
  ProviderExtrasMap,
  ProviderFetchInput,
  ProviderKind,
  ProviderOptionsMap,
  ProviderSearchInput,
  ProviderSearchItem,
  ProviderStatus,
  RouteMode,
  SearchInput,
  SearchMeshConfig,
  SearchOutput,
  SearchProvider,
  SearchResultItem,
} from "./types.js";
import { compareCodeUnits, matchesDomainFilter, normalizeUrl } from "./url.js";

export interface SearchMeshOptions {
  config: SearchMeshConfig;
  registry: ProviderRegistry;
  fetch?: FetchLike;
  close?: () => Promise<void>;
  now?: Clock;
  validateFetchUrl?: (url: string, signal: AbortSignal) => Promise<void>;
  failureThreshold?: number;
  cooldownMs?: number;
}

type CacheEntry =
  | { kind: "search"; value: SearchOutput }
  | { kind: "fetch"; value: FetchOutput };

interface SearchBatchOutcome {
  ok: true;
  order: number;
  provider: string;
  items: ProviderSearchItem[];
  extras?: Record<string, unknown>;
  maxExtrasBytes: number;
}

interface SearchFailureOutcome {
  ok: false;
  degraded: DegradationEntry;
}

type SearchInvokeOutcome = SearchBatchOutcome | SearchFailureOutcome;

function normalizeDomainsForKey(domains?: readonly string[]): string[] {
  if (domains === undefined || domains.length === 0) {
    return [];
  }
  return [
    ...new Set(
      domains
        .map((domain) => domain.trim().toLowerCase())
        .filter((domain) => domain.length > 0),
    ),
  ].sort(compareCodeUnits);
}

function normalizeRequestedProviders(
  rawProviders: readonly string[] | undefined,
  knownIds: readonly string[],
  kind: ProviderKind,
): string[] | undefined {
  if (rawProviders === undefined) {
    return undefined;
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawProviders) {
    const id = raw.trim().toLowerCase();
    if (id.length === 0 || seen.has(id)) {
      continue;
    }
    seen.add(id);
    normalized.push(id);
  }

  if (normalized.length === 0) {
    throw new Error(`Invalid providers for ${kind}: must contain at least one provider ID`);
  }

  const knownSet = new Set(knownIds);
  const unknown = normalized.filter((id) => !knownSet.has(id));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown ${kind} provider(s): ${unknown.join(", ")}. Valid providers: ${knownIds.join(", ")}`,
    );
  }
  return normalized;
}

function formatZodIssues(issues: readonly z.core.$ZodIssue[], secrets: readonly string[]): string {
  const joined = issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      return `${path}${issue.message}`;
    })
    .join("; ");
  return redactSecrets(joined, secrets);
}

function validateRequestedProviderOptions(
  rawOptions: ProviderOptionsMap | undefined,
  providers: readonly (SearchProvider | FetchProvider)[],
  kind: ProviderKind,
  secrets: readonly string[],
): ProviderOptionsMap | undefined {
  if (rawOptions === undefined) {
    return undefined;
  }

  const forbiddenKey = findForbiddenOptionKey(rawOptions);
  if (forbiddenKey !== undefined) {
    throw new Error(`Invalid provider_options for ${kind}: forbidden key "${forbiddenKey}"`);
  }

  const providerIds = Object.keys(rawOptions);
  if (providerIds.length === 0) {
    return undefined;
  }

  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const validated: ProviderOptionsMap = {};

  for (const providerId of providerIds) {
    const provider = byId.get(providerId);
    if (provider === undefined) {
      throw new Error(`Unknown ${kind} provider in provider_options: "${providerId}"`);
    }
    if (provider.optionsSchema === undefined) {
      throw new Error(`Provider "${providerId}" (${kind}) does not accept provider_options`);
    }

    const parsed = provider.optionsSchema.safeParse(rawOptions[providerId]);
    if (!parsed.success) {
      const detail = formatZodIssues(parsed.error.issues, secrets);
      throw new Error(`Invalid provider_options.${providerId} for ${kind}: ${detail}`);
    }
    validated[providerId] = structuredClone(parsed.data);
  }

  return validated;
}

function selectCandidates<T extends { readonly id: string }>(
  defaultList: readonly T[],
  normalizedProviders: readonly string[] | undefined,
  validatedOptions: ProviderOptionsMap | undefined,
): T[] {
  if (normalizedProviders !== undefined) {
    const byId = new Map(defaultList.map((provider) => [provider.id, provider]));
    const selected: T[] = [];
    for (const id of normalizedProviders) {
      const provider = byId.get(id);
      if (provider !== undefined) {
        selected.push(provider);
      }
    }
    return selected;
  }

  if (validatedOptions !== undefined) {
    const byId = new Map(defaultList.map((provider) => [provider.id, provider]));
    const prioritized: T[] = [];
    const seen = new Set<string>();
    for (const id of Object.keys(validatedOptions)) {
      const provider = byId.get(id);
      if (provider !== undefined && !seen.has(id)) {
        prioritized.push(provider);
        seen.add(id);
      }
    }
    for (const provider of defaultList) {
      if (!seen.has(provider.id)) {
        prioritized.push(provider);
      }
    }
    return prioritized;
  }

  return [...defaultList];
}

function cloneCapabilities(
  capabilities: ProviderCapabilities | undefined,
): ProviderCapabilities | undefined {
  if (capabilities === undefined) {
    return undefined;
  }
  const cloned: {
    options?: readonly string[];
    extras?: readonly string[];
    defaults?: readonly string[];
  } = {};
  if (capabilities.options !== undefined && capabilities.options.length > 0) {
    cloned.options = [...capabilities.options];
  }
  if (capabilities.extras !== undefined && capabilities.extras.length > 0) {
    cloned.extras = [...capabilities.extras];
  }
  if (capabilities.defaults !== undefined && capabilities.defaults.length > 0) {
    cloned.defaults = [...capabilities.defaults];
  }
  return Object.keys(cloned).length > 0 ? cloned : undefined;
}

function implicitProviderOrder(
  normalizedProviders: readonly string[] | undefined,
  validatedOptions: ProviderOptionsMap | undefined,
): string[] {
  return normalizedProviders === undefined && validatedOptions !== undefined
    ? Object.keys(validatedOptions)
    : [];
}

function filterExtrasByUrls(
  extras: Record<string, unknown>,
  survivingUrls: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const rawItems = extras["items"];
  if (!Array.isArray(rawItems)) {
    return extras;
  }
  if (
    rawItems.length > 0 &&
    !rawItems.every((entry) => isPlainObject(entry) && typeof entry["url"] === "string")
  ) {
    return extras;
  }

  const keptItems = rawItems.filter((entry) => {
    const url = isPlainObject(entry) ? readString(entry, "url") : undefined;
    return url !== undefined && survivingUrls.has(normalizeUrl(url));
  });

  if (keptItems.length === rawItems.length && rawItems.length > 0) {
    return extras;
  }

  const next: Record<string, unknown> = { ...extras };
  if (keptItems.length > 0) {
    next["items"] = keptItems;
  } else {
    delete next["items"];
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function buildSearchCacheKey(
  input: SearchInput,
  normalizedProviders: readonly string[] | undefined,
  validatedOptions: ProviderOptionsMap | undefined,
): string {
  return `search:${JSON.stringify([
    input.query.trim().toLowerCase(),
    input.maxResults,
    input.mode,
    input.freshness?.trim().toLowerCase() ?? "",
    normalizeDomainsForKey(input.includeDomains),
    normalizeDomainsForKey(input.excludeDomains),
    normalizedProviders ?? [],
    implicitProviderOrder(normalizedProviders, validatedOptions),
    canonicalizeProviderOptions(validatedOptions),
  ])}`;
}

function buildFetchCacheKey(
  input: FetchInput,
  normalizedProviders: readonly string[] | undefined,
  validatedOptions: ProviderOptionsMap | undefined,
): string {
  return `fetch:${JSON.stringify([
    normalizeUrl(input.url),
    input.format,
    input.maxChars,
    input.mode,
    normalizedProviders ?? [],
    implicitProviderOrder(normalizedProviders, validatedOptions),
    canonicalizeProviderOptions(validatedOptions),
  ])}`;
}

function cloneSearchOutput(output: SearchOutput, cacheHit: boolean): SearchOutput {
  const cloned: SearchOutput = {
    results: output.results.map((item) => ({ ...item })),
    usedProviders: [...output.usedProviders],
    degraded: output.degraded.map((entry) => ({ ...entry })),
    cacheHit,
  };
  if (output.providerExtras !== undefined) {
    cloned.providerExtras = structuredClone(output.providerExtras);
  }
  return cloned;
}

function cloneFetchOutput(output: FetchOutput, cacheHit: boolean): FetchOutput {
  const cloned: FetchOutput = {
    ...output,
    usedProviders: [...output.usedProviders],
    degraded: output.degraded.map((entry) => ({ ...entry })),
    cacheHit,
  };
  if (output.providerExtras !== undefined) {
    cloned.providerExtras = structuredClone(output.providerExtras);
  }
  return cloned;
}

function toProviderSearchInput(
  input: SearchInput,
  providerOptions?: Record<string, unknown>,
): ProviderSearchInput {
  const providerInput: ProviderSearchInput = {
    query: input.query,
    maxResults: input.maxResults,
  };
  if (input.freshness !== undefined) {
    providerInput.freshness = input.freshness;
  }
  if (input.includeDomains !== undefined) {
    providerInput.includeDomains = input.includeDomains;
  }
  if (input.excludeDomains !== undefined) {
    providerInput.excludeDomains = input.excludeDomains;
  }
  if (providerOptions !== undefined) {
    providerInput.options = structuredClone(providerOptions);
  }
  return providerInput;
}

function toSearchResultItem(item: ProviderSearchItem, provider: string): SearchResultItem {
  const result: SearchResultItem = {
    title: item.title,
    url: item.url,
    snippet: item.snippet,
    provider,
  };
  if (item.score !== undefined) {
    result.score = item.score;
  }
  if (item.publishedAt !== undefined) {
    result.publishedAt = item.publishedAt;
  }
  return result;
}

function filterSearchItems(
  items: readonly ProviderSearchItem[],
  input: ProviderSearchInput,
): ProviderSearchItem[] {
  return items.filter(
    (item) =>
      item.url.trim().length > 0 &&
      item.title.trim().length > 0 &&
      matchesDomainFilter(item.url, input.includeDomains, input.excludeDomains),
  );
}

function isSsrfBlockedError(err: unknown): boolean {
  return err instanceof ProviderError && err.reason === "blocked_url";
}

function appendCallerAborted(degraded: DegradationEntry[]): void {
  if (!degraded.some((entry) => entry.provider === "caller")) {
    degraded.push({
      provider: "caller",
      reason: "timeout",
      detail: "Request aborted by caller",
    });
  }
}

function emptyFetchOutput(url: string, degraded: DegradationEntry[]): FetchOutput {
  return {
    url,
    finalUrl: url,
    title: "",
    content: "",
    truncated: false,
    usedProviders: [],
    degraded,
    cacheHit: false,
  };
}

export class SearchMesh {
  private readonly config: SearchMeshConfig;
  private readonly registry: ProviderRegistry;
  private readonly fetchImpl: FetchLike;
  private readonly closeHandler: (() => Promise<void>) | undefined;
  private readonly now: Clock;
  private readonly validateFetchUrl: ((url: string, signal: AbortSignal) => Promise<void>) | undefined;
  private readonly cache: LruTtlCache<CacheEntry>;
  private readonly rateLimiter: SlidingWindowRateLimiter;
  private readonly breaker: CircuitBreaker;

  constructor(options: SearchMeshOptions) {
    this.config = options.config;
    this.registry = options.registry;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.closeHandler = options.close;
    this.now = options.now ?? (() => Date.now());
    this.validateFetchUrl = options.validateFetchUrl;
    this.cache = new LruTtlCache<CacheEntry>({
      ttlMs: options.config.cacheTtlMs,
      maxEntries: options.config.cacheMaxEntries,
    });
    this.rateLimiter = new SlidingWindowRateLimiter();

    const breakerOptions: { failureThreshold?: number; cooldownMs?: number } = {};
    if (options.failureThreshold !== undefined) {
      breakerOptions.failureThreshold = options.failureThreshold;
    }
    if (options.cooldownMs !== undefined) {
      breakerOptions.cooldownMs = options.cooldownMs;
    }
    this.breaker = new CircuitBreaker(breakerOptions);
  }

  async close(): Promise<void> {
    await this.closeHandler?.();
  }

  redactText(text: string): string {
    return redactSecrets(text, this.config.secrets);
  }

  getProviderOptionSchemas(kind: ProviderKind): Record<string, z.ZodType<Record<string, unknown>>> {
    const providers =
      kind === "search"
        ? this.registry.listSearch(this.config.searchOrder)
        : this.registry.listFetch(this.config.fetchOrder);
    const schemas: Record<string, z.ZodType<Record<string, unknown>>> = {};
    for (const provider of providers) {
      if (provider.optionsSchema !== undefined) {
        schemas[provider.id] = provider.optionsSchema;
      }
    }
    return schemas;
  }

  async search(input: SearchInput, parentSignal?: AbortSignal): Promise<SearchOutput> {
    const defaultCandidates = this.registry.listSearch(this.config.searchOrder);
    const knownIds = defaultCandidates.map((provider) => provider.id);
    const normalizedProviders = normalizeRequestedProviders(input.providers, knownIds, "search");
    const validatedOptions = validateRequestedProviderOptions(
      input.providerOptions,
      defaultCandidates,
      "search",
      this.config.secrets,
    );

    if (input.maxResults <= 0) {
      return { results: [], usedProviders: [], degraded: [], cacheHit: false };
    }

    const cacheKey = buildSearchCacheKey(input, normalizedProviders, validatedOptions);
    const cached = this.cache.get(cacheKey, this.now());
    if (cached?.kind === "search") {
      return cloneSearchOutput(cached.value, true);
    }

    const candidates = selectCandidates(defaultCandidates, normalizedProviders, validatedOptions);
    const output =
      input.mode === "fuse"
        ? await this.searchFuse(candidates, input, validatedOptions, parentSignal)
        : await this.searchFallback(candidates, input, validatedOptions, parentSignal);

    if (output.usedProviders.length > 0) {
      this.cache.set(
        cacheKey,
        { kind: "search", value: cloneSearchOutput(output, false) },
        this.now(),
      );
    }
    return cloneSearchOutput(output, false);
  }

  async fetch(input: FetchInput, parentSignal?: AbortSignal): Promise<FetchOutput> {
    const defaultCandidates = this.registry.listFetch(this.config.fetchOrder);
    const knownIds = defaultCandidates.map((provider) => provider.id);
    const normalizedProviders = normalizeRequestedProviders(input.providers, knownIds, "fetch");
    const validatedOptions = validateRequestedProviderOptions(
      input.providerOptions,
      defaultCandidates,
      "fetch",
      this.config.secrets,
    );

    // 入口 SSRF 校验优先于缓存读取，确保被拦截地址绝不会命中旧缓存或触发上游调用。
    if (this.validateFetchUrl !== undefined) {
      const { signal, dispose } = this.withTimeoutSignal(parentSignal);
      try {
        await this.validateFetchUrl(input.url, signal);
      } catch (err) {
        return emptyFetchOutput(input.url, [
          toDegradationEntry("ssrf_guard", err, this.config.secrets),
        ]);
      } finally {
        dispose();
      }
    }

    const cacheKey = buildFetchCacheKey(input, normalizedProviders, validatedOptions);
    const cached = this.cache.get(cacheKey, this.now());
    if (cached?.kind === "fetch") {
      return cloneFetchOutput(cached.value, true);
    }

    const candidates = selectCandidates(defaultCandidates, normalizedProviders, validatedOptions);
    const degraded: DegradationEntry[] = [];

    for (const provider of candidates) {
      if (parentSignal?.aborted) {
        appendCallerAborted(degraded);
        break;
      }
      if (!this.tryAcquireProvider(provider, input.mode, degraded)) {
        continue;
      }

      const providerInput: ProviderFetchInput = {
        url: input.url,
        format: input.format,
        maxChars: input.maxChars,
      };
      const optionsSlice = validatedOptions?.[provider.id];
      if (optionsSlice !== undefined) {
        providerInput.options = structuredClone(optionsSlice);
      }

      const { signal, dispose } = this.withTimeoutSignal(parentSignal);
      try {
        const result = await provider.fetch(providerInput, this.createProviderContext(signal));
        if (parentSignal?.aborted) {
          // 外部取消优先于晚到结果：释放可能占用的 half_open 探针，不返回结果也不写缓存。
          this.breaker.recordSuccess(provider.id);
          appendCallerAborted(degraded);
          return emptyFetchOutput(input.url, degraded);
        }
        if (result.content.trim().length === 0) {
          this.breaker.recordSuccess(provider.id);
          degraded.push({ provider: provider.id, reason: "empty_results" });
          continue;
        }

        this.breaker.recordSuccess(provider.id);
        const maxChars = Math.max(0, input.maxChars);
        const truncated = result.content.length > maxChars;
        const output: FetchOutput = {
          url: result.url,
          finalUrl: result.finalUrl,
          title: result.title,
          content: truncated ? result.content.slice(0, maxChars) : result.content,
          truncated,
          usedProviders: [provider.id],
          degraded,
          cacheHit: false,
        };
        if (result.extras !== undefined) {
          const sanitized = sanitizeProviderExtras(
            result.extras,
            this.config.secrets,
            provider.maxExtrasBytes ?? DEFAULT_MAX_PROVIDER_EXTRAS_BYTES,
          );
          if (sanitized !== undefined) {
            output.providerExtras = { [provider.id]: sanitized };
          }
        }
        this.cache.set(
          cacheKey,
          { kind: "fetch", value: cloneFetchOutput(output, false) },
          this.now(),
        );
        return cloneFetchOutput(output, false);
      } catch (err) {
        if (parentSignal?.aborted || isSsrfBlockedError(err)) {
          // 外部取消与目标 SSRF 拦截均非上游故障，释放可能占用的 half_open 探针，不污染熔断器。
          this.breaker.recordSuccess(provider.id);
          degraded.push(toDegradationEntry(provider.id, err, this.config.secrets));
          if (parentSignal?.aborted) {
            appendCallerAborted(degraded);
          }
          return emptyFetchOutput(input.url, degraded);
        }
        this.breaker.recordFailure(provider.id, this.now());
        degraded.push(toDegradationEntry(provider.id, err, this.config.secrets));
      } finally {
        dispose();
      }
    }

    return emptyFetchOutput(input.url, degraded);
  }

  getProvidersStatus(kind?: ProviderKind): ProviderStatus[] {
    const currentNow = this.now();
    const statuses: ProviderStatus[] = [];

    if (kind === undefined || kind === "search") {
      const searchProviders = this.registry.listSearch(this.config.searchOrder);
      searchProviders.forEach((provider, index) => {
        statuses.push(this.buildProviderStatus(provider, index + 1, currentNow));
      });
    }

    if (kind === undefined || kind === "fetch") {
      const fetchProviders = this.registry.listFetch(this.config.fetchOrder);
      fetchProviders.forEach((provider, index) => {
        statuses.push(this.buildProviderStatus(provider, index + 1, currentNow));
      });
    }

    return statuses;
  }

  private async searchFallback(
    candidates: readonly SearchProvider[],
    input: SearchInput,
    validatedOptions: ProviderOptionsMap | undefined,
    parentSignal?: AbortSignal,
  ): Promise<SearchOutput> {
    const degraded: DegradationEntry[] = [];

    for (let index = 0; index < candidates.length; index += 1) {
      if (parentSignal?.aborted) {
        appendCallerAborted(degraded);
        break;
      }
      const provider = candidates[index];
      if (provider === undefined) {
        continue;
      }
      if (!this.tryAcquireProvider(provider, input.mode, degraded)) {
        continue;
      }

      const outcome = await this.invokeSearchProvider(
        provider,
        index,
        toProviderSearchInput(input, validatedOptions?.[provider.id]),
        parentSignal,
      );
      if (parentSignal?.aborted) {
        appendCallerAborted(degraded);
        return { results: [], usedProviders: [], degraded, cacheHit: false };
      }
      if (outcome.ok) {
        const sliced = outcome.items.slice(0, input.maxResults);
        const survivingUrls = new Set(sliced.map((item) => normalizeUrl(item.url)));
        const output: SearchOutput = {
          results: sliced.map((item) => toSearchResultItem(item, provider.id)),
          usedProviders: [provider.id],
          degraded,
          cacheHit: false,
        };
        const finalizedExtras = this.finalizeSearchProviderExtras(
          outcome.extras,
          survivingUrls,
          outcome.maxExtrasBytes,
        );
        if (finalizedExtras !== undefined) {
          output.providerExtras = { [provider.id]: finalizedExtras };
        }
        return output;
      }
      degraded.push(outcome.degraded);
    }

    return { results: [], usedProviders: [], degraded, cacheHit: false };
  }

  private async searchFuse(
    candidates: readonly SearchProvider[],
    input: SearchInput,
    validatedOptions: ProviderOptionsMap | undefined,
    parentSignal?: AbortSignal,
  ): Promise<SearchOutput> {
    const targetCount = Math.max(1, this.config.fuseMaxProviders);
    const degraded: DegradationEntry[] = [];
    const successful: SearchBatchOutcome[] = [];
    const inFlight = new Set<Promise<void>>();
    let nextIndex = 0;

    while (successful.length < targetCount) {
      if (parentSignal?.aborted) {
        break;
      }
      while (inFlight.size + successful.length < targetCount && nextIndex < candidates.length) {
        if (parentSignal?.aborted) {
          break;
        }
        const currentIndex = nextIndex;
        const candidate = candidates[currentIndex];
        nextIndex += 1;
        if (candidate === undefined) {
          break;
        }
        if (!this.tryAcquireProvider(candidate, input.mode, degraded)) {
          continue;
        }

        const task: Promise<void> = this.invokeSearchProvider(
          candidate,
          currentIndex,
          toProviderSearchInput(input, validatedOptions?.[candidate.id]),
          parentSignal,
        )
          .then((outcome) => {
            if (outcome.ok) {
              successful.push(outcome);
            } else {
              degraded.push(outcome.degraded);
            }
          })
          .finally(() => {
            inFlight.delete(task);
          });
        inFlight.add(task);
      }

      if (parentSignal?.aborted || inFlight.size === 0) {
        break;
      }
      await Promise.race(inFlight);
    }

    if (parentSignal?.aborted) {
      // 即使慢 Provider 忽略 abort 并晚到 resolve（甚至凑满 targetCount），也不得返回结果或写缓存，并等待在途任务收敛。
      appendCallerAborted(degraded);
      if (inFlight.size > 0) {
        await Promise.allSettled(inFlight);
      }
      return { results: [], usedProviders: [], degraded, cacheHit: false };
    }

    if (successful.length === 0) {
      return { results: [], usedProviders: [], degraded, cacheHit: false };
    }

    // 按原始候选优先级排序，确保融合平局时顺序稳定且不受响应快慢影响。
    successful.sort((a, b) => a.order - b.order);
    const results = fuseSearchResults(successful, input.maxResults);
    if (results.length === 0) {
      return { results: [], usedProviders: [], degraded, cacheHit: false };
    }

    const output: SearchOutput = {
      results,
      usedProviders: successful.map((batch) => batch.provider),
      degraded,
      cacheHit: false,
    };
    const survivingUrls = new Set(results.map((item) => normalizeUrl(item.url)));
    const providerExtras: ProviderExtrasMap = {};
    for (const batch of successful) {
      const finalizedExtras = this.finalizeSearchProviderExtras(
        batch.extras,
        survivingUrls,
        batch.maxExtrasBytes,
      );
      if (finalizedExtras !== undefined) {
        providerExtras[batch.provider] = finalizedExtras;
      }
    }
    if (Object.keys(providerExtras).length > 0) {
      output.providerExtras = providerExtras;
    }
    return output;
  }

  private finalizeSearchProviderExtras(
    extras: Record<string, unknown> | undefined,
    survivingUrls: ReadonlySet<string>,
    maxExtrasBytes: number,
  ): Record<string, unknown> | undefined {
    if (extras === undefined) {
      return undefined;
    }
    // 先按最终存活 URL 对齐再脱敏截断，避免丢弃项占用字节预算或误触 extras_truncated。
    const aligned = filterExtrasByUrls(extras, survivingUrls);
    if (aligned === undefined) {
      return undefined;
    }
    return sanitizeProviderExtras(aligned, this.config.secrets, maxExtrasBytes);
  }

  private async invokeSearchProvider(
    provider: SearchProvider,
    order: number,
    input: ProviderSearchInput,
    parentSignal?: AbortSignal,
  ): Promise<SearchInvokeOutcome> {
    const { signal, dispose } = this.withTimeoutSignal(parentSignal);
    try {
      const ctx = this.createProviderContext(signal);
      const batch =
        provider.searchWithExtras !== undefined
          ? await provider.searchWithExtras(input, ctx)
          : { items: await provider.search(input, ctx) };
      const filtered = filterSearchItems(batch.items, input);
      this.breaker.recordSuccess(provider.id);
      if (filtered.length === 0) {
        return {
          ok: false,
          degraded: { provider: provider.id, reason: "empty_results" },
        };
      }
      const outcome: SearchBatchOutcome = {
        ok: true,
        order,
        provider: provider.id,
        items: filtered,
        maxExtrasBytes: provider.maxExtrasBytes ?? DEFAULT_MAX_PROVIDER_EXTRAS_BYTES,
      };
      if (batch.extras !== undefined) {
        outcome.extras = batch.extras;
      }
      return outcome;
    } catch (err) {
      if (parentSignal?.aborted || isSsrfBlockedError(err)) {
        this.breaker.recordSuccess(provider.id);
      } else {
        this.breaker.recordFailure(provider.id, this.now());
      }
      return {
        ok: false,
        degraded: toDegradationEntry(provider.id, err, this.config.secrets),
      };
    } finally {
      dispose();
    }
  }

  private withTimeoutSignal(parentSignal?: AbortSignal): {
    signal: AbortSignal;
    dispose: () => void;
  } {
    return createTimeoutSignal(
      parentSignal ?? new AbortController().signal,
      this.config.requestTimeoutMs,
    );
  }

  private getEffectiveRateLimitQps(provider: SearchProvider | FetchProvider): number {
    return provider.getRateLimitQps?.(this.config) ?? provider.defaultRateLimitQps;
  }

  private tryAcquireProvider(
    provider: SearchProvider | FetchProvider,
    mode: RouteMode | FetchRouteMode,
    degraded: DegradationEntry[],
  ): boolean {
    if (!provider.isConfigured(this.config)) {
      degraded.push({ provider: provider.id, reason: "missing_key" });
      return false;
    }

    if (mode === "free" && provider.costTier === "pay_per_use") {
      degraded.push({ provider: provider.id, reason: "skipped_paid" });
      return false;
    }

    const currentNow = this.now();
    // 先判 open 再检查限流，最后才调用 canRequest，避免限流跳过时误占 half_open 单探针。
    if (this.breaker.getState(provider.id, currentNow) === "open") {
      degraded.push({ provider: provider.id, reason: "circuit_open" });
      return false;
    }

    if (!this.rateLimiter.tryAcquire(provider.id, this.getEffectiveRateLimitQps(provider), currentNow)) {
      degraded.push({ provider: provider.id, reason: "rate_limited" });
      return false;
    }

    if (!this.breaker.canRequest(provider.id, currentNow)) {
      degraded.push({ provider: provider.id, reason: "circuit_open" });
      return false;
    }

    return true;
  }

  private createProviderContext(signal: AbortSignal): ProviderContext {
    return {
      config: this.config,
      fetch: this.fetchImpl,
      signal,
      maxBytes: this.config.maxFetchBytes,
      now: this.now,
    };
  }

  private buildProviderStatus(
    provider: SearchProvider | FetchProvider,
    priority: number,
    currentNow: number,
  ): ProviderStatus {
    const configured = provider.isConfigured(this.config);
    const circuitState = this.breaker.getState(provider.id, currentNow);
    const status: ProviderStatus = {
      id: provider.id,
      kind: provider.kind,
      costTier: provider.costTier,
      configured,
      available: configured && circuitState !== "open",
      circuitState,
      rateLimitQps: this.getEffectiveRateLimitQps(provider),
      priority,
    };
    const capabilities = cloneCapabilities(provider.capabilities);
    if (capabilities !== undefined) {
      status.capabilities = capabilities;
    }
    return status;
  }
}
