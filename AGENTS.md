# AGENTS.md — searchmesh-mcp

> 统一 Search + Fetch 的多引擎聚合 MCP 服务：免费/付费混编、自动降级、去重融合、插件化扩展与可观测成本控制。

## 风险分流

| 档位 | 适用范围 | 流程 |
| --- | --- | --- |
| **Lite** | 错字 / 边界清晰局部修复 | Issue 写清验收 → 直接实现 + `verify` + 独立双轴审查 |
| **Standard** | 常规功能 / Provider / 重构 | 完整 A–E，事件触发 F |
| **High Risk** | 单向变更 / 影响大或不明 / 权限 / 向模型传递数据 / 数据清理 / 宿主注入 | 不确定先 `prototype`，强制人工合入，建议 `/retro` |

## A–F 阶段与技能顺序

- **A 需求 / 提 Spec**：`grilling` → `domain-modeling` →（可选）`prototype` → 建 Spec Issue
- **B 架构 / 拆 Ticket**：`codebase-design` → 拆带阻塞边的子 Tickets（ADR/术语先提案确认再落盘）
- **C 实现与单测**：隔离 `worktree` + `tdd`（修 Bug 用 `diagnosing-bugs`）
- **D 独立双轴审查**：`code-review`（Standards 轴含纯净审计 A–E + Spec 轴，严禁自审）
- **E 验证与 PR**：`npm run verify` + CI；涉及 MCP 宿主实测时附真实调用输出
- **F 复盘**：事件触发（重复犯错、CI 失败、人工纠正、高风险合入后）执行复盘并优先下沉确定性检查

## Smart Zone 与 SSOT

- **上下文纪律**：Spec 冻结后执行 `/compact`；每张 Ticket 用全新上下文 + 独立 `worktree`，靠 Issue / commit / 文件路径交接；改依赖时禁止共享 `node_modules` 联接。
- **SSOT 分工**：长期事实放 `docs/`（及待定稿后的 `GLOSSARY.md`），过程契约与想法放 GitHub Issues（不建 `.scratch/`）。
- **双闭环分流**：想法/Issue 会话先查现有 Spec 与 Open Issues → `grilling` → 维护 Issue 并输出闭环状态（不改业务代码）；开发/PR 会话走 A–E。

## 验证命令与合入门禁

- 唯一本地门禁：`npm run verify`（依次执行 `check:docs` → 零警告 `lint` → `typecheck` → `test` → `build`）。
- 本项目为无 GUI 的 MCP 服务；若新增 CLI/Web 调试面，须补无头多场景冒烟并逐图验收。
- **5 条自动合入门禁**（全过才 squash 合入并清理，任一不满足贴 `needs-human`）：
  1. `npm run verify` 与 CI 全绿；
  2. 涉及 UI/交互时通过冒烟并逐图验收（无 UI 时记录真实 MCP/CLI 验证输出）；
  3. 独立双轴 `code-review`（含纯净审计 A–E）无阻塞项，未跳过必需审查；
  4. `Door: two-way` 且 `Blast Radius` 低且可控（四类高风险变更强制人工合入）；
  5. 无标识/配置前缀/对外工具契约破坏性变更，长期决策已同步 `docs/adr/`。
- **合入后清理顺序**：若分支挂在 worktree 中，先断依赖联接 → 删 worktree → 删本地分支 → `gh pr merge --squash`；否则直接 `--delete-branch` → `git worktree prune` → `git fetch --prune` → `git pull origin main` → 清临时产物。

## 长期资产索引

- 编码规范与纯净审计：[CODING_STANDARDS.md](CODING_STANDARDS.md)
- 架构决策记录：[docs/adr/README.md](docs/adr/README.md)
- PR 模板：[.github/pull_request_template.md](.github/pull_request_template.md)
- CI 工作流：[.github/workflows/ci.yml](.github/workflows/ci.yml)
