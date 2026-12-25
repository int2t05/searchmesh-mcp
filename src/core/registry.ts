/**
 * Search / Fetch Provider 注册表，按配置顺序输出候选列表。
 */
import type { FetchProvider, SearchProvider } from "./types.js";

function listOrdered<T extends { readonly id: string }>(
  providers: Map<string, T>,
  order?: readonly string[],
): T[] {
  if (order === undefined) {
    return [...providers.values()];
  }

  const ordered: T[] = [];
  const seen = new Set<string>();
  for (const id of order) {
    if (seen.has(id)) {
      continue;
    }
    const provider = providers.get(id);
    if (provider !== undefined) {
      ordered.push(provider);
      seen.add(id);
    }
  }
  for (const [id, provider] of providers) {
    if (!seen.has(id)) {
      ordered.push(provider);
    }
  }
  return ordered;
}

export class ProviderRegistry {
  private readonly searchProviders = new Map<string, SearchProvider>();
  private readonly fetchProviders = new Map<string, FetchProvider>();

  registerSearch(provider: SearchProvider): void {
    this.searchProviders.set(provider.id, provider);
  }

  registerFetch(provider: FetchProvider): void {
    this.fetchProviders.set(provider.id, provider);
  }

  getSearchProvider(id: string): SearchProvider | undefined {
    return this.searchProviders.get(id);
  }

  getFetchProvider(id: string): FetchProvider | undefined {
    return this.fetchProviders.get(id);
  }

  listSearch(order?: readonly string[]): SearchProvider[] {
    return listOrdered(this.searchProviders, order);
  }

  listFetch(order?: readonly string[]): FetchProvider[] {
    return listOrdered(this.fetchProviders, order);
  }
}
