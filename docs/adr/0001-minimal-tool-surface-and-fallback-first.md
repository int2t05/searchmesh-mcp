# 极简工具面与默认回退优先

对外仅暴露 3 个 MCP 工具（`web_search`、`web_fetch`、`providers_status`），不按单个 Provider 拆分工具；`web_search` 默认采用 `fallback` 路由模式（按优先级串行尝试并在失败/空结果时回退），仅在调用方显式指定 `mode: "fuse"` 时并发多源执行 RRF 融合。

## Considered Options

- **按引擎暴露工具**（如 `exa_search`、`tavily_search`、`deepseek_fetch`）：会迅速膨胀 Agent 上下文并把路由与降级负担甩给模型。
- **默认并发多源融合（`fuse`）**：召回更广，但每次查询都会同时消耗多个付费 Key 额度且尾延迟取决于最慢源；违背“默认省额度、效果优先且稳妥回退”的使用预期。

## Consequences

- 新增或调整底层 Provider 不会改变 MCP 对外工具契约，避免后续破坏性迁移。
- 诊断信息（`used_providers`、`degraded_reason`）须随工具结果内联返回，供 Agent 判断结果可信度与是否需要切 `fuse`。
