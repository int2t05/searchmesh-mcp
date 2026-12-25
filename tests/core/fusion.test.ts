import { describe, expect, it } from "vitest";
import { fuseSearchResults, RRF_K } from "../../src/core/fusion.js";

describe("fuseSearchResults", () => {
  it("RRF_K 固定为 60", () => {
    expect(RRF_K).toBe(60);
  });

  it("按归一化 URL 去重并严格按 1 / (60 + rank) 累加排序", () => {
    const results = fuseSearchResults(
      [
        {
          provider: "exa",
          items: [
            { title: "Doc A", url: "https://Example.COM/a/?utm_source=x#top", snippet: "short" },
            { title: "Doc B", url: "https://example.com/b", snippet: "only exa" },
          ],
        },
        {
          provider: "tavily",
          items: [
            { title: "Doc C", url: "https://example.com/c", snippet: "only tavily" },
            {
              title: "Doc A dup",
              url: "https://example.com/a?fbclid=123",
              snippet: "a much longer snippet from tavily",
              publishedAt: "2026-05-01",
            },
          ],
        },
      ],
      5,
    );

    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({
      title: "Doc A",
      url: "https://Example.COM/a/?utm_source=x#top",
      snippet: "a much longer snippet from tavily",
      publishedAt: "2026-05-01",
      provider: "exa",
      score: 1 / 61 + 1 / 62,
    });
    expect(results[1]).toEqual({
      title: "Doc C",
      url: "https://example.com/c",
      snippet: "only tavily",
      provider: "tavily",
      score: 1 / 61,
    });
    expect(results[2]).toEqual({
      title: "Doc B",
      url: "https://example.com/b",
      snippet: "only exa",
      provider: "exa",
      score: 1 / 62,
    });
  });

  it("同一 Provider 内重复归一化 URL 只按最高排名计分一次，并合并摘要与发布时间", () => {
    const results = fuseSearchResults(
      [
        {
          provider: "exa",
          items: [
            { title: "Doc A", url: "https://example.com/a/", snippet: "tiny" },
            {
              title: "Doc A duplicate",
              url: "https://example.com/a?utm_medium=email",
              snippet: "expanded duplicate snippet",
              publishedAt: "2026-06-01",
            },
            { title: "Doc B", url: "https://example.com/b", snippet: "doc b" },
          ],
        },
      ],
      5,
    );

    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      title: "Doc A",
      url: "https://example.com/a/",
      snippet: "expanded duplicate snippet",
      publishedAt: "2026-06-01",
      provider: "exa",
      score: 1 / 61,
    });
    expect(results[1]?.score).toBe(1 / 63);
  });

  it("平局时保持首次出现顺序并按 maxResults 截断", () => {
    const results = fuseSearchResults(
      [
        {
          provider: "first",
          items: [
            { title: "One", url: "https://example.com/1", snippet: "1" },
            { title: "Two", url: "https://example.com/2", snippet: "2" },
          ],
        },
        {
          provider: "second",
          items: [
            { title: "Three", url: "https://example.com/3", snippet: "3" },
            { title: "Four", url: "https://example.com/4", snippet: "4" },
          ],
        },
      ],
      3,
    );

    expect(results.map((item) => item.title)).toEqual(["One", "Three", "Two"]);
    expect(results[0]?.score).toBe(1 / 61);
    expect(results[1]?.score).toBe(1 / 61);
    expect(results[2]?.score).toBe(1 / 62);
    expect(fuseSearchResults([], 5)).toEqual([]);
    expect(
      fuseSearchResults(
        [{ provider: "first", items: [{ title: "One", url: "https://example.com/1", snippet: "" }] }],
        0,
      ),
    ).toEqual([]);
  });

  it("不会用空字符串或更短摘要覆盖已有信息", () => {
    const results = fuseSearchResults(
      [
        {
          provider: "p1",
          items: [
            {
              title: "Keep",
              url: "https://example.com/keep",
              snippet: "longer existing snippet",
              publishedAt: "2026-01-01",
            },
          ],
        },
        {
          provider: "p2",
          items: [
            {
              title: "Shorter",
              url: "https://example.com/keep/",
              snippet: "short",
              publishedAt: "2026-02-02",
            },
          ],
        },
      ],
      5,
    );

    expect(results[0]?.snippet).toBe("longer existing snippet");
    expect(results[0]?.publishedAt).toBe("2026-01-01");
    expect(results[0]?.provider).toBe("p1");
  });
});
