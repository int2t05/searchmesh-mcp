## Summary

<用最小视图说明改动：tree / diff-sketch / call-tree / pseudocode / Mermaid，术语对齐 `GLOSSARY.md`>

<!-- 每张关联 Issue 单独一行、纯文本书写，如 Closes #1（勿包反引号或顿号） -->
Closes #

## Evidence

- **Before:** <修复前现象 / 失败输出>
- **After:** <修复后输出>

自动验证：
- [ ] `npm run check:docs`
- [ ] `npm run check:boundaries`
- [ ] `npm run lint`
- [ ] `npm run typecheck`
- [ ] `npm run test:coverage`
- [ ] `npm run build`
- [ ] `npm run test:stdio`
- [ ] `npm run test:pack`
- [ ] `npm run check:audit`
- [ ] CI 全绿（Node 20 / 22 / 24 Ubuntu + Node 24 Windows / macOS + `audit` + `llm-review` + `Analyze (javascript-typescript)`）

MCP Smoke Check（工具契约/传输/运行态变更必附真实 `stdio` 调用输出）：
- [ ] 真实 MCP `stdio` 调用输出已附（或注明纯文档/配置不涉及）

## Merge Danger

**Door:** <two-way | one-way>

**Blast Radius:** <low | medium | high，简述影响范围>

`one-way`、影响范围高/不明，或涉及四类高风险（权限 / 向模型传递数据 / 缓存或数据清理 / 宿主注入，含 SSRF 与凭证边界）时，标记 `needs-human`，禁止自动合入。

## Code Review（PR 前必审）

- Reviewer（独立子代理）：
- [ ] Standards 轴（对照 [CODING_STANDARDS.md](../CODING_STANDARDS.md)）
- [ ] 纯净审计 A–E（对照 [CODING_STANDARDS.md](../CODING_STANDARDS.md) 第 4 节；无溯源/冗余/死内容/裂隙/混用残留）
- [ ] Spec 轴（对照关联 Issue）
- [ ] ADR / 长期文档同步（若涉及架构/契约/持久化/发布/测试基建决策或术语变化，已提议并同步 `docs/adr/`、`GLOSSARY.md` 或 `docs/architecture.md`；否则注明「不涉及」）
- Blocking / Non-blocking 摘要：
- 跳过任何必需审查或冒烟检查时，标记 `needs-human`，禁止自动合入。注明跳过项及原因：
