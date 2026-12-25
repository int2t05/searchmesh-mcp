/**
 * 纯内存弹性组件：LRU+TTL 缓存、滑动窗口限流与单探针熔断器。
 */
import type { CircuitState } from "./types.js";

const DEFAULT_RATE_WINDOW_MS = 1000;
const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 60_000;

export class LruTtlCache<T> {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();

  constructor(options: { ttlMs: number; maxEntries: number }) {
    this.ttlMs = options.ttlMs;
    this.maxEntries = options.maxEntries;
  }

  private get enabled(): boolean {
    return this.ttlMs > 0 && this.maxEntries > 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string, now: number): T | undefined {
    if (!this.enabled) {
      return undefined;
    }
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (now >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    // Map 按插入顺序迭代，删除后重插即可将命中条目移到 LRU 最新端。
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, now: number): void {
    if (!this.enabled) {
      return;
    }
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.entries.delete(oldestKey);
    }
    this.entries.set(key, { value, expiresAt: now + this.ttlMs });
  }
}

export class SlidingWindowRateLimiter {
  private readonly windowMs: number;
  private readonly timestamps = new Map<string, number[]>();

  constructor(options: { windowMs?: number } = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_RATE_WINDOW_MS;
  }

  tryAcquire(key: string, maxRequests: number, now: number): boolean {
    if (maxRequests <= 0) {
      return false;
    }
    const cutoff = now - this.windowMs;
    const active = (this.timestamps.get(key) ?? []).filter((ts) => ts > cutoff);
    if (active.length >= maxRequests) {
      this.timestamps.set(key, active);
      return false;
    }
    active.push(now);
    this.timestamps.set(key, active);
    return true;
  }
}

interface BreakerEntry {
  state: CircuitState;
  consecutiveFailures: number;
  openedAt: number;
  probeInFlight: boolean;
}

export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly entries = new Map<string, BreakerEntry>();

  constructor(options: { failureThreshold?: number; cooldownMs?: number } = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD);
    this.cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_COOLDOWN_MS);
  }

  getState(key: string, now: number): CircuitState {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return "closed";
    }
    if (entry.state === "open" && now - entry.openedAt >= this.cooldownMs) {
      entry.state = "half_open";
      entry.probeInFlight = false;
    }
    return entry.state;
  }

  canRequest(key: string, now: number): boolean {
    const state = this.getState(key, now);
    if (state === "closed") {
      return true;
    }
    if (state === "open") {
      return false;
    }
    const entry = this.entries.get(key);
    if (entry === undefined || entry.probeInFlight) {
      return false;
    }
    // half_open 仅放行单次探针，防止冷却结束瞬间惊群。
    entry.probeInFlight = true;
    return true;
  }

  recordSuccess(key: string): void {
    this.entries.delete(key);
  }

  recordFailure(key: string, now: number): void {
    const currentState = this.getState(key, now);
    if (currentState === "open") {
      // open 期间晚到的在途失败不延长既有冷却窗口。
      return;
    }

    const entry = this.entries.get(key) ?? {
      state: "closed" as CircuitState,
      consecutiveFailures: 0,
      openedAt: 0,
      probeInFlight: false,
    };

    if (currentState === "half_open") {
      entry.state = "open";
      entry.consecutiveFailures = this.failureThreshold;
      entry.openedAt = now;
      entry.probeInFlight = false;
      this.entries.set(key, entry);
      return;
    }

    entry.consecutiveFailures += 1;
    if (entry.consecutiveFailures >= this.failureThreshold) {
      entry.state = "open";
      entry.openedAt = now;
      entry.probeInFlight = false;
    }
    this.entries.set(key, entry);
  }
}
