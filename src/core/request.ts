/**
 * SearchMesh 请求规范化、候选排序、缓存键构建与 Provider Extras URL 对齐纯函数。
 */
import { redactSecrets } from "./errors.js";
import {
  canonicalizeProviderOptions,
  sanitizeProviderExtras,
} from "./extras.js";
import { findForbiddenOptionKey } from "./schema.js";
import { isPlainObject, readString } from "./http.js";
import type {
  FetchInput,
  FetchProvider,
  ProviderKind,
  ProviderOptionsMap,
  SearchInput,
  SearchProvider,
} from "./types.js";
import { compareCodeUnits, normalizeUrl } from "./url.js";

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

export function normalizeRequestedProviders(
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

function formatZodIssues(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
  secrets: readonly string[],
): string {
  const joined = issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ` : "";
      return `${path}${issue.message}`;
    })
    .join("; ");
  return redactSecrets(joined, secrets);
}

export function validateRequestedProviderOptions(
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

export function selectCandidates<T extends { readonly id: string }>(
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

export function buildSearchCacheKey(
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

export function buildFetchCacheKey(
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

export function finalizeSearchProviderExtras(
  extras: Record<string, unknown> | undefined,
  survivingUrls: ReadonlySet<string>,
  maxExtrasBytes: number,
  secrets: readonly string[],
): Record<string, unknown> | undefined {
  if (extras === undefined) {
    return undefined;
  }
  // 先按最终存活 URL 对齐再脱敏截断，避免丢弃项占用字节预算或误触 extras_truncated。
  const aligned = filterExtrasByUrls(extras, survivingUrls);
  if (aligned === undefined) {
    return undefined;
  }
  return sanitizeProviderExtras(aligned, secrets, maxExtrasBytes);
}
