# searchmesh-mcp

统一 Search + Fetch 的多引擎聚合 MCP 服务领域词汇表，约束文档、Issue 与代码中的核心概念命名。

## Language

**Provider**:
向聚合层提供搜索或正文抓取能力的一个具体上游数据源（如 `exa`、`deepseek`、`firecrawl`、`readability`）。
_Avoid_: Engine, backend, connector

**Route Mode**:
单次请求在多个 **Provider** 之间的执行策略：`fallback`（按优先级串行尝试，报错或空结果回退）、`fuse`（并发多源去重融合）、`free`（仅使用非按量付费源）。
_Avoid_: Strategy, routing type, mode flag

**Cost Tier**:
**Provider** 的计费分类，用于决定默认优先级顺序：`free_key`（提供免费额度的 Key）、`free_keyless`（免 Key 或自托管免费源）、`pay_per_use`（按调用计费源）。
_Avoid_: Price level, billing plan

**Degradation Reason**:
高优先级 **Provider** 被跳过或调用失败时返回给调用方的结构化原因标识，完整枚举为 `missing_key`、`timeout`、`rate_limited`、`circuit_open`、`empty_results`、`http_error`、`blocked_url`、`network_error`、`invalid_response`、`skipped_paid`。
_Avoid_: Fallback error, skip message

**Circuit Breaker**:
单个 **Provider** 连续失败达到阈值后，在冷却窗口内自动跳过的保护状态。
_Avoid_: Cooldown flag, blacklist

**Normalized URL**:
去除片段、追踪参数并规范化协议/大小写/尾部斜杠后的 URL，用于跨 **Provider** 去重与结果融合。
_Avoid_: Clean URL, canonical link

**Fusion Score**:
在 `fuse` **Route Mode** 下，使用 Reciprocal Rank Fusion（RRF）将多个 **Provider** 的结果排名合并得到的统一排序分。
_Avoid_: Relevance score, merged weight

**Balanced Profile**:
未显式指定单渠道选项时各 **Provider** 采用的默认配置档——启用高信噪比、低成本的特色输出，默认关闭高费用或高 token 噪音载荷。
_Avoid_: Full mode, default raw

**Provider Extras**:
单个 **Provider** 在统一公共结果之外，按自身 ID 命名空间回传、经白名单校验且受体积上限与脱敏约束的可选结构化信息。
_Avoid_: Raw payload, vendor blob
