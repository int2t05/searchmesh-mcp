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

## 依赖边界

上图表示运行时调用。源码依赖遵循 [ADR 0005](adr/0005-five-domain-boundaries-and-deep-mesh.md) 的五域单向 DAG，箭头从引用者指向依赖。

1. **Foundation** 只依赖更低层。L2（`http/config/schema`）→ L1（`errors/url/ip`）→ L0（`meta/types`），允许 L2 直接引用 L0。
2. **Shell** 包含入口与服务端，其他域禁止导入这两个文件。仅 `server.ts` 可装配默认 Provider 与网络、配置和编排实现；检查器拦截其他文件同时引用 `providers/`、`config`、`proxy`、`ssrf`、`mesh` 中任意 3 类及以上模块。
3. **Orchestration** 跨域只依赖底座，经注入接收 Provider、出站请求和入口 URL 校验，禁止导入适配器或网络实现。
4. **Adapters** 只依赖底座中除 `config` 外的模块；直连抓取仅放行 `readability.ts` 从 `src/core/ssrf.ts` 具名导入 `ssrfSafeFetch`，默认注册表工厂 `src/providers/index.ts` 仅放行从 `src/core/registry.ts` 具名导入 `ProviderRegistry`（二者均禁再导出）。Search 与 Fetch 不互引，同类实现不互引，仅允许各级索引汇集下级模块及同目录复用 `search/shared.ts` 或 `fetch/text.ts`。
5. 仅 `config.ts` 可在运行时读取 `process.env` 或导入 `node:process` / `process`。适配器使用 `ctx.fetch`，禁止导入 `undici`、引用 `globalThis`/`global`/`self` 上的 `fetch` 或裸调 `fetch()`。
6. **Network Guard** 跨域只依赖底座，内部仅允许 `ssrf` → `proxy`。全部源码禁止文件级循环，包括纯类型依赖。

`npm run verify` 在文档检查后、lint 前运行 `npm run check:boundaries`。脚本先自检，再用 TypeScript AST 扫描 `src/**/*.ts` 的导入、再导出、动态导入、`require` 和运行时访问。未归类文件和非常量动态导入均阻断验证。

## 对外 MCP 工具面

依据 [ADR 0001](adr/0001-minimal-tool-surface-and-fallback-first.md)，v1 严格暴露 3 个工具：

| 工具 | 主要输入 | 输出要点 |
| --- | --- | --- |
| `web_search` | `query`、`max_results`（默认 5，上限 20）、`mode`（`fallback` \| `fuse` \| `free`，默认 `fallback`）、`freshness`（`day` \| `week` \| `month` \| `year`，可选）、`include_domains`、`exclude_domains`、`providers`（可选，单次限定与排序）、`provider_options`（可选，按 **Provider** ID 分命名空间的强类型选项） | `results[]`（`title`、`url`、`snippet`、`provider`、`score`、`published_at`）、`used_providers`、`degraded`（`{ provider, reason, detail? }[]`）、`cache_hit`、`provider_extras`（可选，有内容时返回） |
| `web_fetch` | `url`、`format`（`markdown` \| `text`，默认 `markdown`）、`max_chars`（默认 20000，范围 `100–200000`）、`mode`（`fallback` \| `free`，默认 `fallback`）、`providers`（可选，单次限定与排序）、`provider_options`（可选，按 **Provider** ID 分命名空间的强类型选项） | `url`、`final_url`、`title`、`content`、`truncated`、`used_providers`、`degraded`（`{ provider, reason, detail? }[]`；入口 SSRF 拦截时 `provider` 为 `"ssrf_guard"`）、`cache_hit`、`provider_extras`（可选，有内容时返回） |
| `providers_status` | 无（或可选 `kind: "search" \| "fetch"`） | 各 **Provider** 的 `id`、`kind`、`cost_tier`、`configured`、`available`、`circuit_state`、`rate_limit_qps`、`priority`、`capabilities`（可选，`{ options?, extras?, defaults? }`，仅声明扩展能力的源返回） |

## 命名空间扩展契约与默认平衡档

依据 [ADR 0004](adr/0004-provider-options-and-extras-namespace.md)，特定引擎的特色输入与输出统一收敛在 `provider_options` 与 **Provider Extras**（`provider_extras`）命名空间内：

- **渠道限定与隐式置顶**：显式传入 `providers` 时先做 trim / 小写 / 去重，未知 ID 直接校验失败，仅按该顺序执行；未传 `providers` 但传入 `provider_options.<id>` 时，按声明顺序将对应 **Provider** 提到队首，其余默认源继续作为 fallback。
- **成本护栏优先**：`mode: "free"` 优先级高于 `providers` 与 `provider_options`，`pay_per_use` 源仍以 `skipped_paid` 跳过。
- **强类型校验与防污染**：`provider_options` 为 strict 对象，拒绝未知 **Provider** ID、未声明 `optionsSchema` 的源、未知嵌套键以及 `__proto__` / `constructor` / `prototype`。
- **缓存隔离**：搜索与抓取缓存键同时纳入归一化后的 `providers`（区分省略与显式传入）、未传 `providers` 时 `provider_options` 的顶层声明顺序，以及递归键排序、剔除 `undefined` 的规范化 `provider_options`，保证默认调用、不同置顶顺序与不同选项互不串缓存，仅内部键序不同的等价选项复用缓存。
- **脱敏与体积上限**：`provider_extras` 经各适配器白名单窄化（并先脱敏再按字段截断）后，核心层按过滤/切片后的最终 `results` 归一化 URL 对齐 `provider_extras.<id>.items`（丢弃未入围项；`items` 为空时移除该键，渠道或全体均无有效内容时省略），再统一执行先脱敏再截断（默认单字符串上限 4000 字符，放宽预算后最多 32000 字符）与单 **Provider** UTF-8 JSON 字节上限（默认 16 KiB，仅显式请求全量载荷时由适配器申请放宽，硬顶 64 KiB）；触发截断时附加 `extras_truncated: true`（依次缩减最长字符串、最长数组、最大顶层键）。
- **默认平衡档**：默认开启高信噪比、低成本的特色输出（如 Exa `highlights`、Tavily `search_depth: "basic"`、DeepSeek Search 内置 `summary`、Firecrawl 与 Jina 元数据），关闭高成本或高噪音载荷（如 Exa `summary`/`text`、`advanced`、`raw_content`、`need_content`、`html`/`rawHtml`）。

| 能力 / **Provider** | 默认平衡档（`defaults`） | `provider_options.<id>` | `provider_extras.<id>` |
| --- | --- | --- | --- |
| Search · `exa` | `highlights`（`maxCharacters: 400`） | `type`、`category`、`highlights`、`highlights_max_chars`（`100–2000`）、`summary`、`text`、`max_age_hours`（`-1–8760`）、`end_published_date`、`output_schema` | `request_id`、`search_time_ms`、`resolved_search_type`、`output`（`content`、`grounding`）、`items`（`url`、`author`、`summary`、`highlights`；`text` 仅在 `text: true` 时返回） |
| Search · `tavily` | `search_depth:basic` | `search_depth`、`topic`、`chunks_per_source`（`1–5`）、`include_answer`、`include_raw_content`、`include_images`、`include_image_descriptions`、`include_favicon`、`start_date`、`end_date`（显式日期优先于 `freshness`）、`country`、`auto_parameters` | `answer`、`response_time`、`follow_up_questions`、`images`、`usage.credits`、`request_id`、`auto_parameters`、`items`（`url`、`images`；`raw_content` 仅在启用 `include_raw_content` 时返回，`favicon` 仅在 `include_favicon: true` 时返回） |
| Search · `deepseek` | 摘要与站点可信度（不默认请求正文） | `ori_question`、`localization`、`need_content`、`before_date`、`lang` | `items`（`url`、`rerank_score`、`authority`、`site_name`、`site_icon`、`summary`；`content` 仅在 `need_content: true` 时返回） |
| Search · `brave` | 上游返回的 `extra_snippets` | `country`、`search_lang`、`ui_lang`、`safesearch`、`extra_snippets`、`result_filter` | `items`（`extra_snippets`）及显式筛选的垂直结果摘要 |
| Search · `searxng` | 来源与诊断 | `categories`、`engines`、`language`、`safesearch`（0–2）、`pageno`（1–100） | `items`（`engine`、`engines`、`category`）、`unresponsive_engines`、`answers`、`infoboxes`、`suggestions`、`corrections` |

- `exa` 的 `deep` 和 `deep-lite` 申请 120 秒超时。显式启用 `exa.text`、`tavily.include_raw_content` 或 `deepseek.need_content` 时单源扩展上限为 64 KiB，单条正文最多 32,000 字符。
- `brave.result_filter`、`searxng.categories` 与 `searxng.engines` 接受字符串数组。Brave 的 `summarizer` 筛选取决于上游版本，扩展不回传其密钥。无网页命中时可从指定垂直结果提取带标题和链接的条目。DeepSeek 的 `before_date` 用 `YYYY-MM-DD`，`lang` 用逗号分隔双字母代码（如 `zh,en`）。
- `duckduckgo` 无额外选项或扩展字段。

| 能力 / **Provider** | 默认平衡档（`defaults`） | `provider_options.<id>` | `provider_extras.<id>` |
| --- | --- | --- | --- |
| Fetch · `firecrawl` | `formats:markdown`、`metadata`（请求其他格式时仍附带 `markdown`） | `formats`（`markdown` / `html` / `rawHtml` / `links` / `summary`）、`only_main_content`、`include_tags`、`exclude_tags`、`wait_for`（`0–30000`）、`max_age`、`mobile`、`proxy`（`basic` / `enhanced` / `auto`）、`location`（`country`、`languages`）、`remove_base64_images`、`block_ads`、`timeout`、`json`、`branding`、`links_with_text`、`images` | `metadata`（`title`、`description`、`language`、`source_url`、`status_code`、`og_title`、`og_description`、`error`）；`html`、`raw_html`、`links`、`summary`，另按同名选项返回 `json`、`branding`、`links_with_text`、`images` |
| Fetch · `jina` | `metadata` | `return_format`（`markdown` / `text` / `html`）、`engine`（`direct` / `browser` / `cf-browser-rendering` / `readerlm-v2`）、`target_selector`、`remove_selector`、`wait_for_selector`（均拒 CR/LF/NUL）、`with_links_summary`（`boolean \| "all"`）、`with_images_summary`、`with_generated_alt`、`retain_images`（`all` / `none` / `alt`）、`cache_tolerance`（`0–86400`）、`no_cache`、`token_budget`、`proxy_country`、`with_iframe`、`with_shadow_dom`、`timeout`（`1–180`） | `description`、`published_time`、`usage`（`tokens`）；`html` 仅在 `return_format: "html"` 时返回 |
| Fetch · `readability` | `metadata` | 无 | HTML 解析可得的 `byline`、`site_name`、`excerpt`、`lang`、`published_time` |

Firecrawl 的 `timeout` 为 1000–120000 毫秒，显式设置时 `wait_for` 不得超过它的一半。正值 `wait_for` 为本地超时额外预留 15 秒渲染时间。`json` 接受可选 `prompt`（1–4000 字符）与受限 `schema`，会请求上游结构化抽取。`branding`、`images` 与 `links_with_text` 为布尔开关，后者启用 `links.includeText`。结构化结果每项最多 6 层、256 个节点，品牌只取配色、字体、排版、间距与组件。图片和链接各限 50 项 HTTP(S) URL。

Jina 的 `token_budget` 为正整数，`proxy_country` 限 ISO 3166-1 已正式分配的两位国家或地区码（大小写均可）、`auto` 或 `none`，使用 `X-Proxy`。`with_iframe` 和 `with_shadow_dom` 仅在为真时发送。`timeout` 按秒传给上游，本地提示最多 120 秒。两渠道仅显式请求 HTML（含 Firecrawl `rawHtml`）时启用 64 KiB 预算，每个 HTML 字段最多 32000 字符。

Fetch 中的 `deepseek`（上游接口仅接受 `{ url }` 并返回 `{ title, content }`）不声明 `provider_options`、`capabilities` 或 `provider_extras`。

## 模块与窄接口（Seam）

- **`SearchProvider` / `FetchProvider`** 声明元数据、可选的 `optionsSchema` 与 `capabilities`，接收注入的 `fetch` 与 `AbortSignal`。搜索只调用 `search(input, ctx)`，统一返回 `{ items, extras? }`。抓取调用 `fetch(input, ctx)`。
- **请求策略** 由可选纯函数 `resolvePolicy(input, config)` 根据已校验的单源选项声明。核心将 `timeoutMs` 建议值封顶于 120000 毫秒，再与环境配置（默认 10000 毫秒）取较大值。入口 URL 校验使用环境超时。单源 `maxExtrasBytes` 仅影响当次扩展输出。
- **`src/core/schema.ts`** 在底座提供选项禁键检查与共享 JSON Schema 校验。根必须为普通对象，根与嵌套对象、数组均计入 6 层限制，序列化后最多 8192 个 UTF-8 字节。任意层拒绝 `__proto__`、`constructor`、`prototype`。
- **`ProviderRegistry`**：按 `id` 注册内置适配器，并按配置顺序输出候选列表。新增内置 **Provider** 只需新增实现文件并在注册表登记，不改动路由器或工具壳。
- **`src/core/request.ts`**：`SearchMesh` 的内部纯模块，负责请求源规范化、选项校验、候选筛选、缓存键构造与搜索扩展结果对齐。
- **`Router`**：负责 `fallback` / `fuse` / `free` 执行编排：
  - `fallback`：跳过未配置、处于 `Circuit Breaker` 开启态、限流不可用或 `free` 模式下属 `pay_per_use` 的 **Provider**，按顺序串行执行，遇报错/超时/空结果记录 `Degradation Reason` 并继续下一个。
  - `fuse`（仅 `web_search`）：并发调用最多 `SEARCHMESH_FUSE_MAX_PROVIDERS`（默认 2）个可用源；任一源失败时从后续候选补位；按 `Normalized URL` 去重后以 RRF（`k = 60`）合并排序。
  - `free`：排除 `pay_per_use` **Provider**（如 `deepseek`），按剩余顺序执行 `fallback`。
- **`Resilience`**：依据 [ADR 0002](adr/0002-zero-native-dependency-memory-state.md)，全部纯内存实现：
  - LRU + TTL 缓存（search 与 fetch 共享 `SEARCHMESH_CACHE_MAX_ENTRIES` 总上限，按规范化请求键缓存成功结果，不缓存瞬时错误）。
  - 滑动窗口限流和熔断均按 `${kind}:${id}` 分键，Search 与 Fetch 互不占用额度或触发对方熔断（DeepSeek 各自默认 5 QPS；`jina` 无 Key 1 QPS，配置 `JINA_API_KEY` 后 5 QPS）。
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
- **资源上限**：所有外部 HTTP 请求必须绑定 `AbortSignal` 超时与流式字节上限，禁止无超时 `fetch`；HTML 正文提取（`readability` / `duckduckgo`）另设 `MAX_HTML_PARSE_CHARS = 1_000_000` 字符上限（单点定义于 `src/core/http.ts`）。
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
