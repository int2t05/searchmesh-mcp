/**
 * 内置 Search Provider 工厂聚合入口。
 */
import type { SearchProvider } from "../../core/types.js";
import { createBraveSearchProvider } from "./brave.js";
import { createDeepseekSearchProvider } from "./deepseek.js";
import { createDuckduckgoSearchProvider } from "./duckduckgo.js";
import { createExaSearchProvider } from "./exa.js";
import { createSearxngSearchProvider } from "./searxng.js";
import { createTavilySearchProvider } from "./tavily.js";

export function createSearchProviders(): SearchProvider[] {
  return [
    createExaSearchProvider(),
    createTavilySearchProvider(),
    createBraveSearchProvider(),
    createDeepseekSearchProvider(),
    createSearxngSearchProvider(),
    createDuckduckgoSearchProvider(),
  ];
}
