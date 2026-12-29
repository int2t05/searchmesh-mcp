# CODING_STANDARDS.md

> 专供 `code-review` 的 Standards 轴与云端 `llm-review` 读取。仅保留需要判断力的规则；能确定性拦截的规则下沉进 [eslint.config.js](./eslint.config.js)、[tsconfig.json](./tsconfig.json)、[scripts/check-docs.mjs](./scripts/check-docs.mjs) 与 [scripts/check-boundaries.mjs](./scripts/check-boundaries.mjs)。

`npm run verify` 依次执行 `check:docs` → `check:boundaries` → `lint`（零警告）→ `typecheck` → `test:coverage` → `build` → `test:stdio` → `test:pack`。依赖审计单独运行 `npm run check:audit`。

## 1. 架构与安全边界

- **统一抽象与极简工具面**：MCP 对外工具保持收敛，底层通过标准 `SearchProvider` / `FetchProvider` 协议扩展；特定引擎的特色输入/输出须收敛在强类型白名单命名空间（`provider_options` / `provider_extras`）内，禁止平铺泄漏到公共顶层字段或无校验盲传。
- **扩展输出护栏与默认平衡档**：Provider 扩展输出须经白名单窄化、先凭证脱敏再做单源字符/体积上限截断（统一复用 `redactAndTruncate`）后进入核心层并返回给模型；默认平衡档不得静默开启高成本或高噪音全量载荷（如 `raw_content`、全量 `html`、Tavily `advanced`）。
- **配置集中读取**：环境变量、默认值与 API Key 仅在配置层读取与校验；日志、错误信息与返回给模型的结果中严禁泄露凭证。
- **网络与外部输入防护**：所有 `web_fetch` / 外部抓取路径须具备 SSRF 防护、超时控制、响应体体积上限与可控重试；禁止无超时 `fetch`。
- **单点定义**：错误码、配置键、URL 归一化与默认超时等跨模块常量单点定义，不跨文件复制。

## 2. 类型策略

- 编译严格度以 [tsconfig.json](./tsconfig.json) 为准（已启用 `strict`、`noImplicitAny`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`noUnusedLocals`、`noUnusedParameters`、`noPropertyAccessFromIndexSignature`、`verbatimModuleSyntax`、`allowUnreachableCode: false`、`allowUnusedLabels: false`）。
- 公共契约、Provider 接口与 MCP 工具输入输出 schema 显式标注类型；简单局部函数可依赖类型推断。
- 禁用 `any`（ESLint 已拦截）；外部 API JSON 响应在 Provider 边界校验/窄化后再进入核心层。
- 使用测试替身时，确认断言依赖被测操作产生的状态变化，预置结果不能让缺失的操作通过测试。

## 3. 注释与 Anti-slop

- 注释默认用简洁中文，只解释非显而易见的意图、外部引擎 quirk 与约束，不复述代码字面含义。
- 涉及历史权衡或难以回滚的决策，写入 `docs/adr/`。
- 禁止投机抽象、无意义包装层与冗余防御分支；把 workaround 注释视为重构信号。
- 安全与边界修复的回归测试须可证伪（撤回修复分支后测试必红），禁止静默 `skip`/`todo`/`only`（`check:docs` AST 已拦截）或只验证 stub 自身回显的假阳性断言。

## 4. 纯净审计（PR 前必扫，同步 PR 模板）

- **A 溯源残留**：无标签式溯源（`vX 新增` / `已观测` / `保留`）；正文不嵌版本号或“之前是 X 现改为 Y”；按主题维度而非加入批次组织。
- **B 装饰与冗余**：删无信息增量的装饰图/注释；不把 benchmark 角标当卖点；同一规则/常量单点定义；少用除非/注意/例外/HACK 特例 guard。
- **C 死内容**：排查“统一/一律/必须”却未全仓做到的死指令、死链接/过时引用、无消费者死字段/死参数。
- **D doc/impl 裂隙**：校验项与动作一一对应；产物路径与清单/ADR 索引同步；跨实例共享结构无命名/顺序 drift；章节与编号不跳号。
- **E 语言与平台残留**：正文叙述语言一致（标识符与专有名词除外）；通用规范不混入特定平台/工具实现细节。
