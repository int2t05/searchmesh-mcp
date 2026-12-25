/**
 * 内置 Fetch Provider 工厂出口，顺序与 DEFAULT_FETCH_ORDER 对齐。
 */
import type { DnsLookupFn } from "../../core/ssrf.js";
import type { FetchProvider } from "../../core/types.js";
import { DeepSeekFetchProvider } from "./deepseek.js";
import { FirecrawlFetchProvider } from "./firecrawl.js";
import { JinaFetchProvider } from "./jina.js";
import { ReadabilityFetchProvider } from "./readability.js";

export function createFetchProviders(options?: { lookup?: DnsLookupFn }): FetchProvider[] {
  return [
    new FirecrawlFetchProvider(),
    new JinaFetchProvider(),
    new DeepSeekFetchProvider(),
    new ReadabilityFetchProvider(options?.lookup),
  ];
}
