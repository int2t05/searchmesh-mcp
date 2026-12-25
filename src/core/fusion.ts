/**
 * RRF（Reciprocal Rank Fusion）多源搜索结果去重与融合器。
 */
import type { ProviderSearchItem, SearchResultItem } from "./types.js";
import { normalizeUrl } from "./url.js";

export const RRF_K = 60;

export interface ProviderSearchBatch {
  provider: string;
  items: readonly ProviderSearchItem[];
}

interface FusionEntry {
  item: SearchResultItem;
  score: number;
  order: number;
}

export function fuseSearchResults(
  providerResults: readonly ProviderSearchBatch[],
  maxResults: number,
): SearchResultItem[] {
  if (maxResults <= 0) {
    return [];
  }

  const fused = new Map<string, FusionEntry>();
  let nextOrder = 0;

  for (const batch of providerResults) {
    const seenInProvider = new Set<string>();

    for (let index = 0; index < batch.items.length; index += 1) {
      const candidate = batch.items[index];
      if (candidate === undefined) {
        continue;
      }

      const key = normalizeUrl(candidate.url);
      const existing = fused.get(key);

      if (existing === undefined) {
        const representative: SearchResultItem = {
          title: candidate.title,
          url: candidate.url,
          snippet: candidate.snippet,
          provider: batch.provider,
        };
        if (candidate.publishedAt !== undefined && candidate.publishedAt.length > 0) {
          representative.publishedAt = candidate.publishedAt;
        }
        fused.set(key, {
          item: representative,
          score: 1 / (RRF_K + index + 1),
          order: nextOrder,
        });
        nextOrder += 1;
        seenInProvider.add(key);
        continue;
      }

      // 同一 Provider 内重复 URL 仅按首次出现的最高排名计分一次，防止单源刷分。
      if (!seenInProvider.has(key)) {
        existing.score += 1 / (RRF_K + index + 1);
        seenInProvider.add(key);
      }

      // 保留主代表来源与 URL，仅补全更长摘要及缺失的发布时间。
      if (candidate.snippet.length > existing.item.snippet.length) {
        existing.item.snippet = candidate.snippet;
      }
      if (
        (existing.item.publishedAt === undefined || existing.item.publishedAt.length === 0) &&
        candidate.publishedAt !== undefined &&
        candidate.publishedAt.length > 0
      ) {
        existing.item.publishedAt = candidate.publishedAt;
      }
    }
  }

  return [...fused.values()]
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, maxResults)
    .map((entry) => {
      const output: SearchResultItem = {
        title: entry.item.title,
        url: entry.item.url,
        snippet: entry.item.snippet,
        provider: entry.item.provider,
        score: entry.score,
      };
      if (entry.item.publishedAt !== undefined) {
        output.publishedAt = entry.item.publishedAt;
      }
      return output;
    });
}
