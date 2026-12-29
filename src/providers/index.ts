/**
 * 默认内置 Search / Fetch Provider 注册表工厂。
 */
import { ProviderRegistry } from "../core/registry.js";
import type { DnsLookupFn } from "../core/types.js";
import { createFetchProviders } from "./fetch/index.js";
import { createSearchProviders } from "./search/index.js";

export function createDefaultRegistry(options?: { lookup?: DnsLookupFn }): ProviderRegistry {
  const registry = new ProviderRegistry();
  for (const provider of createSearchProviders()) {
    registry.registerSearch(provider);
  }
  for (const provider of createFetchProviders(options)) {
    registry.registerFetch(provider);
  }
  return registry;
}
