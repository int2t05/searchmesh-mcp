# searchmesh-mcp

[![CI](https://github.com/int2t05/searchmesh-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/int2t05/searchmesh-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/int2t05/searchmesh-mcp)](https://github.com/int2t05/searchmesh-mcp/releases)
[![npm](https://img.shields.io/npm/v/searchmesh-mcp)](https://www.npmjs.com/package/searchmesh-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node >= 20.19.0](https://img.shields.io/badge/node-%3E%3D20.19.0-brightgreen.svg)](package.json)

统一 Search + Fetch 的多引擎聚合 MCP 服务：免费/付费混编、自动降级、跨引擎去重融合与插件化 Provider 协议。

## 核心特性

- **极简工具面**：仅暴露 3 个 MCP 工具：`web_search`、`web_fetch`、`providers_status`，输出字段统一使用 `snake_case`。
- **成本感知路由**：默认 `fallback`（按优先级串行回退）；`web_search` 支持 `fuse`（多源并发 + URL 归一化去重 + RRF 融合）；`web_search` / `web_fetch` 均支持 `free`（跳过 `pay_per_use` 源）。
- **零 Key 可用**：未配置任何 API Key 时仍可通过 `duckduckgo` 搜索与 `readability` 正文抓取直接运行（`jina` 也支持无 Key 低频调用）。
- **弹性与安全**：内置纯内存 LRU+TTL 缓存、滑动窗口限流、连续失败熔断、SSRF 防护（协议/IP 段/DNS 与逐跳重定向复检）、响应体积上限及凭证脱敏。

## MCP 客户端配置（stdio）

零 Key 快速启动：

```json
{
  "mcpServers": {
    "searchmesh": {
      "command": "npx",
      "args": ["-y", "searchmesh-mcp"]
    }
  }
}
```

配置常用 API Key 与顺序覆盖（按需填写占位符）：

```json
{
  "mcpServers": {
    "searchmesh": {
      "command": "npx",
      "args": ["-y", "searchmesh-mcp"],
      "env": {
        "EXA_API_KEY": "<your-exa-api-key>",
        "TAVILY_API_KEY": "<your-tavily-api-key>",
        "FIRECRAWL_API_KEY": "<your-firecrawl-api-key>",
        "SEARCHMESH_SEARCH_ORDER": "exa,tavily,brave,deepseek,searxng,duckduckgo",
        "SEARCHMESH_FETCH_ORDER": "firecrawl,jina,deepseek,readability"
      }
    }
  }
}
```

## 渠道限定与命名空间扩展

`web_search` 与 `web_fetch` 均支持可选的 `providers`（单次限定渠道与顺序）和按 Provider ID 分命名空间的强类型 `provider_options`，响应中经白名单校验、先脱敏再截断（默认单字符串上限 4000 字符、单源 16 KiB，显式请求全量内容时适配器可申请至多 32000 字符、单源 64 KiB；超限时附加 `extras_truncated: true`）后按需返回 `provider_extras`；`providers_status` 会为支持扩展的渠道返回 `capabilities`。

- 未传 `providers` 但指定 `provider_options.<id>` 时，对应渠道自动提到本次尝试队首，其余默认源继续作为 fallback。
- `mode: "free"` 成本护栏优先级高于 `providers` 与 `provider_options`，按量计费源仍按 `skipped_paid` 跳过。
- 默认采用平衡档：开启高信噪比特色输出，默认关闭高费用或高噪音载荷。

```json
{
  "query": "Model Context Protocol specification",
  "providers": ["tavily"],
  "provider_options": {
    "tavily": {
      "search_depth": "basic",
      "topic": "general",
      "include_answer": "basic"
    }
  }
}
```

```json
{
  "url": "https://example.com",
  "provider_options": {
    "firecrawl": {
      "only_main_content": true,
      "formats": ["markdown", "links"]
    }
  }
}
```

| 能力 / Provider | 默认平衡档 | 支持的 `provider_options.<id>` | 返回的 `provider_extras.<id>` |
| --- | --- | --- | --- |
| Search · `exa` | `highlights` | `type`、`category`、`highlights`、`highlights_max_chars`、`summary`、`text`、`max_age_hours`、`end_published_date`、`output_schema` | `request_id`、`search_time_ms`、`resolved_search_type`、`output`、`items`（`author`、`summary`、`highlights`，按需 `text`） |
| Search · `tavily` | `search_depth:basic` | `search_depth`、`topic`、`chunks_per_source`、`include_answer`、`include_raw_content`、`include_images`、`include_image_descriptions`、`include_favicon`、`start_date`、`end_date`、`country`、`auto_parameters` | `answer`、`response_time`、`follow_up_questions`、`images`、`usage.credits`、`request_id`、`auto_parameters`、`items`（`images`，按需 `raw_content`、`favicon`） |
| Search · `deepseek` | 摘要与站点可信度 | `ori_question`、`localization`、`need_content`、`before_date`、`lang` | `items`（`rerank_score`、`authority`、`site_name`、`site_icon`、`summary`，按需 `content`） |
| Search · `brave` | 上游返回的 `extra_snippets` | `country`、`search_lang`、`ui_lang`、`safesearch`、`extra_snippets`、`result_filter` | `items`（`extra_snippets`）及显式筛选的垂直结果摘要 |
| Search · `searxng` | 来源与诊断 | `categories`、`engines`、`language`、`safesearch`（0–2）、`pageno`（1–100） | `items`（`engine`、`engines`、`category`）、`unresponsive_engines`、`answers`、`infoboxes`、`suggestions`、`corrections` |

- `exa` 的 `deep` 和 `deep-lite` 申请 120 秒超时。显式启用 `exa.text`、`tavily.include_raw_content` 或 `deepseek.need_content` 时单源扩展上限为 64 KiB，单条正文最多 32,000 字符。
- `brave.result_filter`、`searxng.categories` 与 `searxng.engines` 接受字符串数组。Brave 的 `summarizer` 筛选取决于上游版本，扩展不回传其密钥。无网页命中时可从指定垂直结果提取带标题和链接的条目。DeepSeek 的 `before_date` 用 `YYYY-MM-DD`，`lang` 用逗号分隔双字母代码（如 `zh,en`）。
- `duckduckgo` 无额外选项或扩展字段。

| 能力 / Provider | 默认平衡档 | 支持的 `provider_options.<id>` | 返回的 `provider_extras.<id>` |
| --- | --- | --- | --- |
| Fetch · `firecrawl` | `formats:markdown`、`metadata`（请求其他格式时仍附带 `markdown`） | `formats`、`only_main_content`、`include_tags`、`exclude_tags`、`wait_for`、`max_age`、`mobile`、`proxy`、`location`、`remove_base64_images`、`block_ads`、`timeout`、`json`、`branding`、`links_with_text`、`images` | `metadata`；按请求 `formats` 返回 `html`、`raw_html`、`links`、`summary`，另按同名选项返回 `json`、`branding`、`links_with_text`、`images` |
| Fetch · `jina` | `metadata` | `return_format`、`engine`、`target_selector`、`remove_selector`、`wait_for_selector`、`with_links_summary`、`with_images_summary`、`with_generated_alt`、`retain_images`、`cache_tolerance`、`no_cache`、`token_budget`、`proxy_country`、`with_iframe`、`with_shadow_dom`、`timeout` | `description`、`published_time`、`usage`；仅在 `return_format: "html"` 时返回 `html` |
| Fetch · `readability` | `metadata` | 无 | HTML 解析可得的 `byline`、`site_name`、`excerpt`、`lang`、`published_time` |

Fetch 中的 `deepseek` 无额外选项或扩展字段。完整字段取值范围与缓存/截断规则见 [docs/architecture.md](docs/architecture.md) 与 [ADR 0004](docs/adr/0004-provider-options-and-extras-namespace.md)。

## 默认优先级与环境变量

默认顺序、成本分层与全部环境变量定义以 [docs/architecture.md](docs/architecture.md) 为单点事实来源：

- Search：`exa` → `tavily` → `brave` → `deepseek` → `searxng` → `duckduckgo`
- Fetch：`firecrawl` → `jina` → `deepseek` → `readability`

常用环境变量包括 `EXA_API_KEY`、`TAVILY_API_KEY`、`BRAVE_API_KEY`、`DEEPSEEK_API_KEY`、`FIRECRAWL_API_KEY`、`JINA_API_KEY`、`SEARXNG_BASE_URL` 以及 `SEARCHMESH_SEARCH_ORDER` / `SEARCHMESH_FETCH_ORDER` 等；未设置的 Key 对应 Provider 会自动跳过。

## 代理环境

已内置基于 `undici` 的代理支持：在 Node 20.19+ / 22 / 24 下配置 `HTTP_PROXY` / `HTTPS_PROXY`（及 `ALL_PROXY` 回退，仅支持 `http:` / `https:` 协议）与 `NO_PROXY`（支持 `*`、域名/后缀、端口、IPv4/IPv6 CIDR）即可自动生效，无需显式传入 `NODE_USE_ENV_PROXY=1`；上述变量均兼容大小写，大写非空时优先于小写。非 HTTP(S) 代理（如 `socks5://`）或非法值会被安全忽略；协议代理无效或缺失时回退到合法的 HTTP(S) `ALL_PROXY`，否则直连；代理 URL 中包含的凭证会纳入脱敏列表。注意仅实际经代理出站的请求在本地 `readability` DNS 校验后由代理侧完成最终解析；命中 `NO_PROXY` 绕过或单协议不匹配的本地直连抓取仍执行连接期 DNS 固定。

## 本地开发与门禁

运行环境要求 Node `>= 20.19.0`。

```bash
npm ci
cp .env.example .env # 可选：仅作参考（服务不自动读取 .env，需用 node --env-file=.env 或 MCP env 注入）
git config core.hooksPath .githooks # 启用 pre-push 轻量静态校验
npm run verify
npm run check:audit
```

`npm run verify` 包含：`check:docs`（Markdown 相对死链、过程性文档拦截、已退役标识、测试 `skip`/`todo`/`only`/`skipIf`/`runIf` 与 `.each` 链 AST 禁令、版本与 doc/impl 双向一致性校验）、`check:boundaries`（五域单向依赖、六条硬禁边与循环依赖 AST 检查及负例自检）、类型感知 `lint`（零警告）、`typecheck`（含 `src/`、`tests/`、`scripts/**/*.mjs`、`scripts/**/*.d.mts` 与 `vitest.config.ts`）、`test:coverage`（覆盖率阈值门禁）、`build`（并赋予 `dist/index.js` 可执行权限）、`test:stdio`（`stdio`、CJS `linkedom`、代理与本地 HTTP 集成冒烟）与 `test:pack`（打包白名单、运行时依赖边界与独立启动冒烟）；另有 `npm run check:audit`（`npm audit --audit-level=high`）用于依赖漏洞审计。

本地运行 `npm run test:mutation`（需 Node ≥ 22.18.0）可对六个安全核心模块做 Stryker 变异测试。总分低于 85% 时命令失败，JSON 报告写入 `reports/mutation/mutation.json`。[mutation.yml](./.github/workflows/mutation.yml) 每周日北京时间 10:00 运行，也可手动触发。变异测试不纳入 `verify` 或 PR 门禁。

## 真实渠道冒烟验证（可选）

本地执行 `npm run build` 后运行 `npm run smoke:live`，或在 Actions 手动触发 [Smoke live](.github/workflows/smoke-live.yml)（同名仓库 Secrets）。巡检可能消耗额度，不加入 `verify`、PR 门禁或定时任务。

- Search 读取 `EXA_API_KEY`、`TAVILY_API_KEY`、`BRAVE_API_KEY`、`DEEPSEEK_API_KEY`、`SEARXNG_BASE_URL`，每源请求 1 条结果。
- Fetch 读取 `FIRECRAWL_API_KEY`、`JINA_API_KEY`、`DEEPSEEK_API_KEY`，每源抓取 `https://example.com/`，正文上限 1000 字符。

仅调用已配置凭证的渠道（不含免 Key 渠道：`jina` 须配 Key，`duckduckgo`/`readability` 不在此脚本内）。可用 `SMOKE_LIVE_PROVIDERS` 按逗号分隔的 ID 缩小范围（如 `exa,jina`，`deepseek` 会检查两个工具）。通过 `dist/index.js` 的 MCP stdio 校验来源、结果、扩展和凭证泄漏，仅打印各源 PASS/FAIL。任一失败或无匹配配置（`NO_CREDENTIALS`）均退出 1。

## 协作文档

- [CONTRIBUTING.md](CONTRIBUTING.md)
- [CHANGELOG.md](CHANGELOG.md)
- [SECURITY.md](SECURITY.md)
- [LICENSE](LICENSE)
- [AGENTS.md](AGENTS.md)
- [GLOSSARY.md](GLOSSARY.md)
- [docs/architecture.md](docs/architecture.md)
- [CODING_STANDARDS.md](CODING_STANDARDS.md)
- [docs/adr/README.md](docs/adr/README.md)
