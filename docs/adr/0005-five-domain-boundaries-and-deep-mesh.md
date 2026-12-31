# 5 域单向依赖与 SearchMesh 注入式深模块边界

在不改变对外 3 个 MCP 工具契约与 `SearchMesh` 单一测试 seam 的前提下，将仓库按 3 层 5 个逻辑域收口为严格单向依赖的有向无环图（DAG）：

- **传输壳层（Shell）**：入口与 MCP Server 薄壳；`server` 作为唯一装配根（Composition Root），负责同时装配配置、出站代理、入口 SSRF 校验、默认 **Provider** 注册表与 `SearchMesh`。
- **底座层（Foundation）**：元信息、领域契约与类型、配置加载、错误与脱敏截断、URL/IP 纯解析工具、HTTP 读取与解析上限辅助、共享 JSON Schema 守卫；同层仅允许 `meta`/`types` ← `errors`/`url`/`ip` ← `http`/`config`/`schema` 单向引用，禁止向上依赖。
- **网络安全层（Network Guard）**：隔离式出站代理与 SSRF 防护，仅依赖底座层；保持 `ssrf` → `proxy` 单向依赖与 `WeakMap` 隔离传递（见 [ADR 0003](0003-isolated-proxy-and-direct-dns-pinning.md)），禁止 `proxy` 反向依赖 `ssrf`。
- **编排核心层（Orchestration）**：注册表、纯内存弹性组件、RRF 融合、命名空间扩展治理、请求规范化与 `SearchMesh` 聚合路由器；仅依赖底座层，严禁直接导入适配器或网络安全层实现（继续通过依赖注入接收 `fetch` 与 `validateFetchUrl`）。
- **适配器层（Adapters）**：Search 与 Fetch **Provider** 实现、各自内部纯辅助模块与默认注册表工厂；仅依赖底座层中除 `config` 外的模块，仅 `readability` 允许具名导入 `src/core/ssrf.ts` 的 `ssrfSafeFetch`，仅默认注册表工厂 `src/providers/index.ts` 允许具名导入 `src/core/registry.ts` 的 `ProviderRegistry`（二者均禁再导出）；Search 与 Fetch 之间、同层适配器之间严禁互引（放行各自目录索引装配与 `search/shared.ts`、`fetch/text.ts` 共享纯辅助）。

## 硬禁边（6 条）

1. **底座禁向上依赖**：底座层严禁导入编排、网络守卫、适配器或传输壳。
2. **唯一装配根**：除传输壳入口与测试外，严禁导入 `server` 或 `index`；仅 `server` 可同时装配 `config`、`proxy`、`ssrf`、`providers` 与 `mesh`。
3. **编排核心零具体实现依赖**：`SearchMesh` 及编排核心模块严禁直接导入 `providers/`、`proxy` 或 `ssrf`。
4. **适配器隔离**：`search/` 与 `fetch/` 严禁互引，同层适配器严禁互引（放行各自目录索引装配与 `search/shared.ts`、`fetch/text.ts` 共享纯辅助）；适配器严禁导入 `config`、`proxy`、`ssrf`、`mesh`、`registry`、`resilience`、`fusion`、`extras` 或 `request`（仅默认注册表工厂 `src/providers/index.ts` 允许从 `src/core/registry.ts` 具名导入 `ProviderRegistry`，仅 `src/providers/fetch/readability.ts` 允许从 `src/core/ssrf.ts` 具名导入 `ssrfSafeFetch`，二者均禁再导出）。
5. **运行时副作用收敛**：仅 `config` 模块允许运行时读取 `process.env`；适配器严禁直接调用 `globalThis.fetch`（须使用注入的 `ctx.fetch`）。
6. **网络层无反向循环**：`proxy` 严禁导入 `ssrf`，全仓源码禁止文件级循环依赖。

## Considered Options

- **将网络相关模块搬迁至独立子目录（如 `src/core/network/`）**：目录视觉更规整，但需批量改动大量导入路径与测试引用，且无实际隔离收益；相比之下，保留既有路径并以 AST 边界脚本锁定单向依赖的迁移成本与风险更低。
- **按路由/缓存/状态将 `SearchMesh` 拆分为多个独立编排类（如 `search-router`、`fetch-router`、`cache-keys`、`status`）**：文件更短，但对外 seam 扩散成多个浅模块，调用方与测试需跨越更多接口；相比之下，保持 `SearchMesh` 单一深模块接口，仅在内部抽出纯请求规范化与对齐逻辑（`src/core/request.ts`），兼顾可读性与高内聚测试面。
- **仅靠 ESLint `no-restricted-imports` 维护边界**：无法简洁准确地表达基于目录与单点白名单（仅 `readability` 具名导入 `ssrfSafeFetch`、仅 `providers/index` 具名导入 `ProviderRegistry`）、排除注释中 `process.env` 误报、以及全仓文件级循环依赖检查；相比之下，复用仓库已依赖的 TypeScript AST 编写独立 `scripts/check-boundaries.mjs` 并接入 `npm run verify` 更精确且零新增依赖。
- **5 域单向 DAG + `SearchMesh` 深模块内部分拆 + TS AST 硬禁边校验（采用）**：最小改动消除全部跨层依赖，保持现有公共契约与 ADR 0001–0004 不变，并以确定性门禁防漂移。

## Consequences

- **契约与脱敏单点下沉**：DNS 查找类型（`DnsLookupFn`、`DnsLookupAddress`）归入底座 `types`，纯文本与脱敏截断（`truncateText`、`redactAndTruncate`）归入底座 `errors`，HTML 解析字符上限常量（`MAX_HTML_PARSE_CHARS`）归入底座 `http`，使适配器层彻底解除对编排层 `extras` 与装配出口对 `ssrf` 的依赖。
- **装配与测试 seam 稳定**：`SearchMesh` 对外方法与注入选项不变，既有集成测试与契约测试继续穿过相同 seam；新增内部纯模块 `src/core/request.ts` 仅由编排层消费。
- **门禁确定性执行**：硬禁边校验已落地为 `scripts/check-boundaries.mjs` 并串联进 `npm run verify`，`docs/architecture.md` 与 `CODING_STANDARDS.md` 均已与实现对齐。
- **高风险变更人工合入**：涉及脱敏截断、配置判定、路由或向模型返回数据路径的重构切片仍按仓库高风险分级执行独立双轴审查与人工合入。
- **单一搜索契约** 让所有搜索适配器从 `search(input, ctx)` 返回 `ProviderSearchBatchResult`，无扩展时仅返回 `items`。编排层无需探测扩展方法。
- **请求策略** 由搜索和抓取适配器通过可选纯函数 `resolvePolicy(input, config)` 申报 `timeoutMs` 与 `maxExtrasBytes`。核心将超时建议限制在 120 秒内再与环境配置取较大值，扩展预算遵守 [ADR 0004](0004-provider-options-and-extras-namespace.md)。编排层不解释具体渠道选项。
- **弹性隔离** 以 `${kind}:${id}` 标识滑动窗口与熔断状态，避免同名渠道的 Search 和 Fetch 相互消耗配额或传播故障。`providers_status.available` 仍取决于配置与熔断状态，不反映瞬时限流。
