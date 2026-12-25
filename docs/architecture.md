# 架构设计（v1）

本文定义 `searchmesh-mcp` 的核心模块、窄接口（seam）、路由与成本策略、安全边界与测试策略。领域术语见 [GLOSSARY.md](../GLOSSARY.md)，已锁定的长期取舍见 [docs/adr/](adr/README.md)。

## 总体数据流

```mermaid
flowchart LR
    Client["MCP Client (stdio)"] --> Server["MCP Server Shell"]
    Server --> Mesh["SearchMesh Core"]
    Mesh --> Guard["SSRF Guard & Limits"]
    Mesh --> Resilience["LRU Cache / RateLimiter / CircuitBreaker"]
    Mesh --> Registry["ProviderRegistry"]
    Registry --> SearchAdapters["Search Providers\nexa · tavily · brave · deepseek · searxng · duckduckgo"]
    Registry --> FetchAdapters["Fetch Providers\nfirecrawl · jina · deepseek · readability"]
    SearchAdapters --> Fusion["URL Normalizer & RRF Fusion"]
```

核心逻辑与 `stdio` 传输层完全解耦：MCP Server 只是薄壳，负责参数校验与响应序列化；所有路由、缓存、限流、熔断、SSRF 防护与融合均收拢在 `SearchMesh` 深模块内。

## 对外 MCP 工具面

依据 [ADR 0001](adr/0001-minimal-tool-surface-and-fallback-first.md)，v1 严格暴露 3 个工具：

| 工具 | 主要输入 | 输出要点 |
| --- | --- | --- |
| `web_search` | `query`、`max_results`（默认 5，上限 20）、`mode`（`fallback` \| `fuse` \| `free`，默认 `fallback`）、`freshness`（`day` \| `week` \| `month` \| `year`，可选）、`include_domains`、`exclude_domains` | `results[]`（`title`、`url`、`snippet`、`provider`、`score`、`published_at`）、`used_providers`、`degraded`（`{ provider, reason, detail? }[]`）、`cache_hit` |
| `web_fetch` | `url`、`format`（`markdown` \| `text`，默认 `markdown`）、`max_chars`（默认 20000，范围 `100–200000`）、`mode`（`fallback` \| `free`，默认 `fallback`） | `url`、`final_url`、`title`、`content`、`truncated`、`used_providers`、`degraded`（`{ provider, reason, detail? }[]`；入口 SSRF 拦截时 `provider` 为 `"ssrf_guard"`）、`cache_hit` |
| `providers_status` | 无（或可选 `kind: "search" \| "fetch"`） | 各 **Provider** 的 `id`、`kind`、`cost_tier`、`configured`、`available`、`circuit_state`、`rate_limit_qps`、`priority` |

## 模块与窄接口（Seam）

- **`SearchProvider` / `FetchProvider`**：统一扩展契约。每个适配器声明静态元数据（`id`、`kind`、`costTier`、默认 `rateLimitQps`、`isConfigured(config)`）与单一执行方法（`search(input, ctx)` / `fetch(input, ctx)`），接收注入的 `fetch` 与 `AbortSignal` 以保持可测。
- **`ProviderRegistry`**：按 `id` 注册内置适配器，并按配置顺序输出候选列表。新增内置 **Provider** 只需新增实现文件并在注册表登记，不改动路由器或工具壳。
- **`Router`**：负责 `fallback` / `fuse` / `free` 执行编排：
  - `fallback`：跳过未配置、处于 `Circuit Breaker` 开启态、限流不可用或 `free` 模式下属 `pay_per_use` 的 **Provider**，按顺序串行执行，遇报错/超时/空结果记录 `Degradation Reason` 并继续下一个。
  - `fuse`（仅 `web_search`）：并发调用最多 `SEARCHMESH_FUSE_MAX_PROVIDERS`（默认 2）个可用源；任一源失败时从后续候选补位；按 `Normalized URL` 去重后以 RRF（`k = 60`）合并排序。
  - `free`：排除 `pay_per_use` **Provider**（如 `deepseek`），按剩余顺序执行 `fallback`。
- **`Resilience`**：依据 [ADR 0002](adr/0002-zero-native-dependency-memory-state.md)，全部纯内存实现：
  - LRU + TTL 缓存（search 与 fetch 共享 `SEARCHMESH_CACHE_MAX_ENTRIES` 总上限，按规范化请求键缓存成功结果，不缓存瞬时错误）。
  - 每 **Provider** 滑动窗口限流（如 DeepSeek 默认 5 QPS；`jina` 无 Key 1 QPS，配置 `JINA_API_KEY` 后 5 QPS）。
  - 连续失败熔断（默认连续失败 3 次开启冷却 60 秒，冷却结束后半开试探）。
- **`Config`**：集中读取环境变量与默认值，严禁在适配器或日志中散落 `process.env` 读取或输出密钥。

## 默认优先级与成本分层

默认遵循**有免费额度的 Key 优先于按量付费源，零 Key 免费源兜底**：

| 能力 | 默认顺序 | **Cost Tier** 分布 |
| --- | --- | --- |
| Search | `exa` → `tavily` → `brave` → `deepseek` → `searxng` → `duckduckgo` | `exa`/`tavily`/`brave`：`free_key`；`deepseek`：`pay_per_use`（0.75 USD / 1k，独立 `POST /v1/tools/search`）；`searxng`/`duckduckgo`：`free_keyless` |
| Fetch | `firecrawl` → `jina` → `deepseek` → `readability` | `firecrawl`：`free_key`；`jina`：`free_key`（无 Key 时 1 QPS 低频调用，配置 `JINA_API_KEY` 后本地限流提升至 5 QPS）；`deepseek`：`pay_per_use`（0.75 USD / 1k，独立 `POST /v1/tools/fetch`）；`readability`：`free_keyless` |

> `searxng` 仅在配置 `SEARXNG_BASE_URL` 后视为已启用。顺序可通过 `SEARCHMESH_SEARCH_ORDER` / `SEARCHMESH_FETCH_ORDER` 逗号分隔覆盖：指定顺序置前，未列出的已注册源按默认顺序追加末尾。

搜索过滤条件透传：`brave`、`deepseek`、`searxng` 与 `duckduckgo` 通过查询操作符（`site:`/`-site:`、`after:`）或上游参数（`freshness`、`time_range`、`df`）透传过滤条件；聚合层返回前还会统一按 `include_domains` / `exclude_domains` 复核过滤结果。

## 环境变量契约（单点定义于配置模块）

| 变量 | 作用 | 默认值 |
| --- | --- | --- |
| `EXA_API_KEY` | 启用 `exa` Search | 未设置（跳过） |
| `TAVILY_API_KEY` | 启用 `tavily` Search | 未设置（跳过） |
| `BRAVE_API_KEY` | 启用 `brave` Search | 未设置（跳过） |
| `DEEPSEEK_API_KEY` | 启用 `deepseek` Search / Fetch | 未设置（跳过） |
| `FIRECRAWL_API_KEY` | 启用 `firecrawl` Fetch | 未设置（跳过） |
| `JINA_API_KEY` | 提升 `jina` Fetch 限额（未设置时 1 QPS，设置后本地限流提升至 5 QPS） | 可选 |
| `SEARXNG_BASE_URL` | 启用自托管 `searxng` Search | 未设置（跳过） |
| `SEARCHMESH_SEARCH_ORDER` | 覆盖 Search 顺序（指定置前，未列出源按默认顺序追加末尾） | 见上表 |
| `SEARCHMESH_FETCH_ORDER` | 覆盖 Fetch 顺序（指定置前，未列出源按默认顺序追加末尾） | 见上表 |
| `SEARCHMESH_REQUEST_TIMEOUT_MS` | 单次上游请求超时（ms） | `10000` |
| `SEARCHMESH_FUSE_MAX_PROVIDERS` | `fuse` 模式并发源上限 | `2` |
| `SEARCHMESH_CACHE_TTL_MS` | 内存结果缓存 TTL（ms） | `300000` |
| `SEARCHMESH_CACHE_MAX_ENTRIES` | 内存 LRU 最大条数（search 与 fetch 共享总上限） | `200` |
| `SEARCHMESH_MAX_FETCH_BYTES` | `web_fetch` 单响应体上限（bytes） | `5242880`（5 MiB） |
| `HTTP_PROXY` | HTTP 出站代理（仅 `http:`/`https:`，大写优先、空白回退 `http_proxy`） | 未设置（直连） |
| `HTTPS_PROXY` | HTTPS 出站代理（仅 `http:`/`https:`，大写优先、空白回退 `https_proxy`） | 未设置（直连） |
| `ALL_PROXY` | 对应协议代理无效或缺失时的回退代理（仅 `http:`/`https:`，大写优先、空白回退 `all_proxy`） | 未设置 |
| `NO_PROXY` | 代理绕过规则（`*`、域名/后缀、端口、IPv4/IPv6 CIDR，大写优先、空白回退 `no_proxy`） | 未设置 |

## 安全边界

- **SSRF 防护**：`web_fetch` 及本地 `readability` 抓取前校验协议仅限 `http:` / `https:`，拒绝内嵌凭证与保留主机名，解析 DNS 并拦截回环、私网（RFC 1918 / ULA）、链路本地与云元数据地址（如 `169.254.169.254`）；入口拦截返回 `{ provider: "ssrf_guard", reason: "blocked_url" }`，每次重定向后重新校验目标地址。所有本地直连抓取（含无代理直连、命中 `NO_PROXY` 绕过及单协议代理不匹配直连）均通过连接期 DNS 固定消除 TOCTOU rebinding 窗口；仅实际经代理出站的请求在本地校验后由代理侧完成最终出站解析。
- **资源上限**：所有外部 HTTP 请求必须绑定 `AbortSignal` 超时与流式字节上限，禁止无超时 `fetch`；HTML 正文提取（`readability` / `duckduckgo`）另设 `MAX_HTML_CHARS = 1_000_000` 字符上限。
- **凭证与脱敏**：任何错误消息、`Degradation Reason`、`providers_status` 输出与日志均禁止包含 API Key、代理 URL 内嵌凭证或原始认证请求头。

## 测试 Seam 与验证

- **核心测试 Seam**：`SearchMesh` 模块接受注入的 `ProviderRegistry`、时钟函数 `now()` 与 HTTP `fetch` 实现。单测穿过该窄接口验证：回退链顺序、空结果/报错/超时降级、熔断开启与半开恢复、滑动窗口限流、LRU 缓存命中、`fuse` 并发补位 + URL 归一化去重 + RRF 排序、SSRF 拦截与重定向二次校验、密钥脱敏。
- **适配器契约测试**：各 Provider 使用注入的 stub `fetch` 校验请求路径/鉴权头、非 2xx 错误映射、超时取消与响应体窄化，避免测试依赖真实外网或消耗 Key。
- **真实 `stdio` 冒烟**：通过 `npm run test:stdio` 拉起构建后的 `dist/index.js`（含软链入口与本地 HTTP 集成场景），发送真实 MCP `initialize` / `tools/list` / `tools/call`（`providers_status` 等）验证协议闭环，并通过 `npm run test:pack` 校验发布包白名单与独立启动。

## Out of Scope（v1）

- HTTP / SSE / Streamable HTTP 服务端传输模式
- 运行时动态加载第三方 npm 插件
- SQLite / 磁盘持久化缓存与调用账单存储
- 无头浏览器（Playwright / Puppeteer）JS 渲染
- CAPTCHA / 反爬绕过
- 本地 RAG / 向量检索
