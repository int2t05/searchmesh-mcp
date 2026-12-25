## 变更摘要

<!-- 每张关联 Issue 单独一行、纯文本书写，如 Closes #1（勿包反引号或顿号） -->
Closes #

## 风险评估（Merge Danger）

- `Door`: `two-way` / `one-way`
- `Blast Radius`: `low` / `medium` / `high`
- 是否涉及四类高风险（权限 / 向模型传递数据 / 缓存或数据清理 / 宿主注入）：`否` / `是`

## Evidence

- [ ] `npm run verify`（含 `check:docs`、零警告类型感知 lint、类型检查、覆盖率测试、构建、`test:stdio`、`test:pack`）与 `npm run check:audit` 全绿
- [ ] CI 全绿
- [ ] MCP `stdio` 真实调用验证输出（无 UI 变更时）或无头冒烟逐图验收（有 UI 变更时）

## Code Review（独立双轴）

- Reviewer（独立子代理）：
- Standards 轴（含纯净审计 A–E）：`PASS` / `BLOCK`
- Spec 轴（对照关联 Issue）：`PASS` / `BLOCK`
- Blocking / Non-blocking 摘要：

## ADR / 文档同步

- [ ] 无长期决策变更，或已同步 `docs/adr/` 与 `GLOSSARY.md` 提案

## 纯净审计（A–E）

- [ ] **A 溯源残留**：无标签式溯源（如 `vX 新增` / `之前是 X 现改为 Y`），按主题维度组织
- [ ] **B 装饰与冗余**：无冗余包装/装饰注释，同一规则或常量单点定义
- [ ] **C 死内容**：无死链接、死字段、死参数或未全仓落地的“一律/必须”指令
- [ ] **D doc/impl 裂隙**：产物路径、ADR 索引与代码一致，校验项与动作一一对应
- [ ] **E 语言与平台残留**：叙述语言一致（标识符/专有名词除外），通用规范不含特定平台细节
