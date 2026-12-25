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
npm install
npm run verify
npm run check:audit
```

`npm run verify` 包含：`check:docs`（Markdown 相对死链、已退役标识、版本与 doc/impl 双向一致性校验）、类型感知 `lint`（零警告）、`typecheck`（含 `src/`、`tests/` 与 `vitest.config.ts`）、`test:coverage`（覆盖率阈值门禁）、`build`（并赋予 `dist/index.js` 可执行权限）、`test:stdio`（`stdio`、CJS `linkedom`、代理与本地 HTTP 集成冒烟）与 `test:pack`（打包白名单、运行时依赖边界与独立启动冒烟）；另有 `npm run check:audit`（`npm audit --audit-level=high`）用于依赖漏洞审计。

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
