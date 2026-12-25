# searchmesh-mcp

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

## 默认优先级与环境变量

默认顺序、成本分层与全部环境变量定义以 [docs/architecture.md](docs/architecture.md) 为单点事实来源：

- Search：`exa` → `tavily` → `brave` → `deepseek` → `searxng` → `duckduckgo`
- Fetch：`firecrawl` → `jina` → `deepseek` → `readability`

常用环境变量包括 `EXA_API_KEY`、`TAVILY_API_KEY`、`BRAVE_API_KEY`、`DEEPSEEK_API_KEY`、`FIRECRAWL_API_KEY`、`JINA_API_KEY`、`SEARXNG_BASE_URL` 以及 `SEARCHMESH_SEARCH_ORDER` / `SEARCHMESH_FETCH_ORDER` 等；未设置的 Key 对应 Provider 会自动跳过。

## 代理环境

在 Node 22.21+ / 24.0+ 下若通过 `HTTP_PROXY` / `HTTPS_PROXY` 走代理访问上游，需显式传入 `NODE_USE_ENV_PROXY=1`（Node 20 无原生 env proxy 支持）。注意启用代理时，本地 `readability` 的 DNS 校验仅覆盖本机解析结果，实际出站连接解析由代理侧完成。

## 本地开发与门禁

```bash
npm install
npm run verify
npm run check:audit
```

`npm run verify` 包含：`check:docs`（Markdown 相对死链、已退役标识与 doc/impl 双向一致性校验）、类型感知 `lint`（零警告）、`typecheck`（含 `src/` 与 `tests/`）、`test:coverage`（覆盖率阈值门禁）、`build`（并赋予 `dist/index.js` 可执行权限）、`test:stdio`（`stdio` 与本地 HTTP 集成冒烟）与 `test:pack`（打包白名单与独立启动冒烟）；另有 `npm run check:audit`（`npm audit --audit-level=high`）用于依赖漏洞审计。

## 协作文档

- [AGENTS.md](AGENTS.md)
- [GLOSSARY.md](GLOSSARY.md)
- [docs/architecture.md](docs/architecture.md)
- [CODING_STANDARDS.md](CODING_STANDARDS.md)
- [docs/adr/README.md](docs/adr/README.md)
