# 隔离式出站代理与直连连接期 DNS 固定

使用 `undici` 按 `SearchMesh` 实例创建隔离的出站代理 Dispatcher（解析 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`），同时让所有本地直连抓取（含无代理直连、命中 `NO_PROXY` 绕过及单协议代理不匹配直连）在连接期单次解析并固定已校验的公网 IP，不依赖 Node 全局 `NODE_USE_ENV_PROXY=1`。

## Considered Options

- **依赖 `NODE_USE_ENV_PROXY=1` 进程级全局开关**：零额外代理依赖，但要求所有 MCP 宿主配置额外环境变量，难以按单实例做 `env` 隔离与测试，且无法对不同出站路径分别控制连接期 DNS 固定。
- **通过 `undici` 为代理与直连共挂一个共享 `Agent`**：实现更简单，但 `NO_PROXY` 或单协议代理不匹配回退直连时会绕过连接期 `lookup` 固定，重新暴露 DNS rebinding（TOCTOU）窗口。

## Consequences

- 用户只需配置标准代理环境变量即可开箱走代理，跨实例配置互不污染，`close()` 时优雅回收连接池。
- `createProxyFetch` 通过 `WeakMap` 向 `ssrfSafeFetch` 暴露只读代理配置，确保每跳重定向前都能准确判定走代理还是走直连 DNS 固定；仅实际经代理出站的请求由代理侧完成最终出站解析。
- 引入纯 JS 依赖 `undici`（零传递依赖），需与 `engines.node` 最低版本保持兼容。
