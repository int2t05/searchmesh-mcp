# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) 与 [Semantic Versioning](https://semver.org/spec/v2.0.0.html)。

## [0.1.1] - 2026-12-25

### 修复

- 修复 `.github/workflows/release.yml` 的 tarball 路径前缀（`./release-assets/*.tgz`）与 OIDC Trusted Publishing 配置，并使 GitHub Release 资产上传幂等；同时让测试统一引用 `DEFAULT_USER_AGENT` 避免版本硬编码。

## [0.1.0] - 2026-12-25

### 新增

- 极简 `stdio` MCP 工具面：`web_search`、`web_fetch`、`providers_status`（输出统一 `snake_case`）。
- 三种路由策略：`fallback`（优先级串行回退）、`fuse`（多源并发 + URL 归一化去重 + RRF 融合）、`free`（跳过 `pay_per_use` 源）。
- 内置 6 个 Search Provider（`exa`、`tavily`、`brave`、`deepseek`、`searxng`、`duckduckgo`）与 4 个 Fetch Provider（`firecrawl`、`jina`、`deepseek`、`readability`），支持过滤操作符/参数透传与零 Key 兜底运行。
- 纯内存弹性机制：共享 LRU+TTL 缓存、每 Provider 滑动窗口限流（`jina` 配置 `JINA_API_KEY` 后提升至 5 QPS）与单探针熔断器。
- SSRF 防护：拦截私网/保留 IPv4 与 IPv6 段、内嵌凭证 URL、保留主机名与逐跳重定向，直连抓取通过连接期 DNS 固定消除 TOCTOU rebinding 窗口。
- 内置基于 `undici` 的隔离式出站代理支持：`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY`（大小写兼容、IPv4/IPv6 CIDR 与精确 zone id、代理凭证脱敏，无需 `NODE_USE_ENV_PROXY=1`）。
- 完整本地与 CI 门禁：文档双向校验、零警告类型感知 ESLint、全仓 `tsc` 类型检查、V8 覆盖率阈值、离线 `stdio`/代理/CJS 冒烟、打包依赖边界校验与 `npm audit` 审计。
