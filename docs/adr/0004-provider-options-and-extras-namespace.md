# 命名空间化强类型 Provider 扩展与默认平衡档

在保持 3 个主 MCP 工具面（`web_search`、`web_fetch`、`providers_status`）不变的前提下，在 `web_search` 与 `web_fetch` 中引入可选的 `providers`（单次渠道限定与排序）与按 Provider ID 分命名空间的强类型 `provider_options` / `provider_extras`，并为做厚后的适配器采用默认平衡档（高信噪比、低成本的特色输出默认开启，高费用或高 token 噪音项默认关闭）。

- 未传 `providers` 但显式指定 `provider_options.<id>` 时，自动按声明顺序将对应 **Provider** 提到本次尝试队首，其余默认源仍保留作 fallback。
- `mode: "free"` 成本护栏优先级高于 `providers` 与 `provider_options`，`pay_per_use` **Provider** 仍按 `skipped_paid` 跳过。
- 缓存键纳入归一化后的 `providers` 与键排序稳定的规范化 `provider_options`，确保默认调用与带选项调用互不串缓存。
- `provider_extras` 经白名单校验、先脱敏再按字段与单源体积截断后挂载；无内容时省略该字段（不返回 `null` 或 `{}`）。
- 对本身无额外可选参数或特色返回字段的上游接口（如仅接受 `{ url }` 并返回 `{ title, content }` 的 DeepSeek Fetch），维持极简契约，不虚构空扩展选项。

## Considered Options

- **仅保留最小公共交集**：实现最简单、契约最窄，但各 **Provider** 的特色字段与高质量参数被压扁，Agent 被迫退回挂载多套原厂 MCP。
- **按 Provider 拆分独立 MCP 工具**：参数类型最直观，但工具面膨胀至十余个，增加上下文开销与工具选择错误，违背 [ADR 0001](0001-minimal-tool-surface-and-fallback-first.md)。
- **无类型原始 JSON 透传**：改动最小，但失去 schema 发现能力、类型约束与体积/脱敏护栏，容易引入参数误用与凭证或高噪音载荷泄漏。
- **命名空间化强类型扩展 + 默认平衡档 + 隐式置顶（采用）**：兼顾极简工具面、可发现的强类型校验、默认高信噪比体验、成本护栏与统一安全边界。

## Consequences

- 公共顶层字段与 `fuse` 模式下的 RRF 融合语义保持稳定；未命中或未产生特色字段时不输出 `provider_extras`。
- 缓存键区分省略与显式限定的 `providers`；省略 `providers` 时纳入 `provider_options` 顶层声明顺序，并对嵌套 `provider_options` 做递归键排序与 `undefined` 清理，确保不同置顶顺序与选项互不串缓存、仅内部键序不同的等价选项复用缓存。
- 每个启用扩展的适配器各自维护其 `optionsSchema`、字段级截断上限、可选的请求策略、能力摘要与契约测试；核心层统一收敛校验、置顶、脱敏、截断（单源默认 16 KiB，显式请求全量内容时最多 64 KiB，单字段从默认最多 4000 字符按需放宽至 16000–32000 字符）、按最终结果对齐 `items` 与缓存隔离。
- 上游接口本身不支持可选参数或特色输出时，不编造占位选项或空扩展结构。
- 默认平衡档允许在上游已返回时提取来源与可信度、摘要片段、用量与请求标识、解析元数据和诊断信息。正文、原始 HTML、结构化抽取与垂直结果块须显式请求。各源支持的字段以[能力表](../architecture.md)为准。
- Exa 与 Firecrawl 的结构化抽取共用底座 JSON Schema 守卫。根须为普通对象，含根在内最多嵌套 6 层对象或数组，序列化后最多 8192 个 UTF-8 字节，所有层级均禁止 `__proto__`、`constructor`、`prototype`。在解析可能丢弃禁键前检查原始输入。
