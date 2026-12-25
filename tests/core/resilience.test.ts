import { describe, expect, it } from "vitest";
import {
  CircuitBreaker,
  LruTtlCache,
  SlidingWindowRateLimiter,
} from "../../src/core/resilience.js";

describe("LruTtlCache", () => {
  it("命中时刷新 LRU 顺序，超容量时淘汰最久未使用条目", () => {
    const cache = new LruTtlCache<string>({ ttlMs: 1000, maxEntries: 2 });
    cache.set("a", "1", 0);
    cache.set("b", "2", 0);
    expect(cache.get("a", 10)).toBe("1");

    cache.set("c", "3", 20);
    expect(cache.size).toBe(2);
    expect(cache.get("b", 30)).toBeUndefined();
    expect(cache.get("a", 30)).toBe("1");
    expect(cache.get("c", 30)).toBe("3");

    // 覆盖已有 key 应更新值并刷新 LRU 顺序，不误淘汰另一条较新条目。
    cache.set("a", "1-updated", 40);
    expect(cache.size).toBe(2);
    cache.set("d", "4", 50);
    expect(cache.get("c", 60)).toBeUndefined();
    expect(cache.get("a", 60)).toBe("1-updated");
    expect(cache.get("d", 60)).toBe("4");
  });

  it("过期条目在读取时立即剔除", () => {
    const cache = new LruTtlCache<string>({ ttlMs: 100, maxEntries: 5 });
    cache.set("k", "v", 1000);
    expect(cache.get("k", 1099)).toBe("v");
    expect(cache.get("k", 1100)).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("TTL 或容量 <= 0 时退化为 no-op", () => {
    const zeroTtl = new LruTtlCache<string>({ ttlMs: 0, maxEntries: 5 });
    zeroTtl.set("k", "v", 0);
    expect(zeroTtl.get("k", 0)).toBeUndefined();
    expect(zeroTtl.size).toBe(0);

    const zeroCap = new LruTtlCache<string>({ ttlMs: 1000, maxEntries: 0 });
    zeroCap.set("k", "v", 0);
    expect(zeroCap.get("k", 0)).toBeUndefined();
    expect(zeroCap.size).toBe(0);
  });
});

describe("SlidingWindowRateLimiter", () => {
  it("在滑动窗口内限制请求速率并在窗口滑过后恢复", () => {
    const limiter = new SlidingWindowRateLimiter({ windowMs: 1000 });
    expect(limiter.tryAcquire("deepseek", 2, 100)).toBe(true);
    expect(limiter.tryAcquire("deepseek", 2, 600)).toBe(true);
    expect(limiter.tryAcquire("deepseek", 2, 900)).toBe(false);
    expect(limiter.tryAcquire("other", 2, 900)).toBe(true);

    // 100ms 的调用在 1100ms 时刚好滑出 1000ms 窗口
    expect(limiter.tryAcquire("deepseek", 2, 1100)).toBe(true);
    expect(limiter.tryAcquire("deepseek", 2, 1200)).toBe(false);
  });

  it("maxRequests <= 0 时始终拒绝", () => {
    const limiter = new SlidingWindowRateLimiter();
    expect(limiter.tryAcquire("exa", 0, 0)).toBe(false);
    expect(limiter.tryAcquire("exa", -1, 0)).toBe(false);
  });
});

describe("CircuitBreaker", () => {
  it("连续失败达阈值开启，冷却后转 half_open 且并发仅放行一次探针", () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 60_000 });

    expect(breaker.getState("exa", 0)).toBe("closed");
    breaker.recordFailure("exa", 10);
    breaker.recordFailure("exa", 20);
    expect(breaker.getState("exa", 20)).toBe("closed");

    breaker.recordFailure("exa", 30);
    expect(breaker.getState("exa", 30)).toBe("open");
    expect(breaker.canRequest("exa", 59_999)).toBe(false);

    // 冷却期满转 half_open，只放行一个探针
    expect(breaker.getState("exa", 60_030)).toBe("half_open");
    expect(breaker.canRequest("exa", 60_030)).toBe(true);
    expect(breaker.canRequest("exa", 60_031)).toBe(false);

    // 探针失败立即重新打开并重置冷却计时
    breaker.recordFailure("exa", 60_050);
    expect(breaker.getState("exa", 60_050)).toBe("open");
    expect(breaker.canRequest("exa", 120_049)).toBe(false);
    expect(breaker.canRequest("exa", 120_050)).toBe(true);

    // 探针成功恢复 closed
    breaker.recordSuccess("exa");
    expect(breaker.getState("exa", 120_051)).toBe("closed");
    expect(breaker.canRequest("exa", 120_051)).toBe(true);
  });

  it("open 期间晚到的失败不延长既有冷却窗口", () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 1000 });
    breaker.recordFailure("tavily", 100);
    expect(breaker.getState("tavily", 500)).toBe("open");
    breaker.recordFailure("tavily", 800);
    expect(breaker.getState("tavily", 1100)).toBe("half_open");
  });
});
