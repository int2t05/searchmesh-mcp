# AGENTS.md — searchmesh-mcp

> 统一 Search + Fetch 的多引擎聚合 MCP 服务（TypeScript ESM + Node ≥ 20.19.0，免费/付费混编、报错回退、RRF 融合与插件化 Provider 协议）。

## 按风险选流程（各档均遵守合入门禁）

| 分级 | 范围 | 流程 |
|---|---|---|
| Lite | 错字、边界明确的局部逻辑修复 | Issue 写清验收，免独立 Spec 和拆票，从 C 开始 |
| Standard | 常规功能、Provider 接入、重构 | 完整 A–E，按事件触发 F |
| High Risk | 单向变更、影响大或不明、权限 / 向模型传递数据 / 缓存或数据清理 / 宿主注入（含 SSRF 与凭证边界） | 完整 A–E；不确定必做 `prototype`，强制人工合入，建议 `retro` |

## 工作流与技能加载（按阶段先 `read_file` 读取）

**按会话意图双闭环分流**：
- **想法 / Issue 会话**（记录想法、提/改/整理 Issue）：查重代码、现有 Spec 与 Open Issues（优先归入现有 Spec，同模块多张散票主动合并为 Spec）→ 边界未决必读 `grilling` 分轮提问 → 落盘/拆票/整理前**必先 `read_file` 读取 `to-spec` / `to-tickets`（整理存量必读 `triage`）**并优先套用 `.github/ISSUE_TEMPLATE/` → 自动新建/更新/合并 Issue 并回贴「Issue 闭环状态」（新建 / 更新 / 关联 / 待提 ADR），不改业务代码。
- **开发 / PR 会话**（实现 Issue、修 Bug、重构、提 PR）：按风险档执行下表 A–E（事件触发 F）。

| 阶段 | 负责角色 | 必加载技能（按序） | 完成标准 |
|---|---|---|---|
| **A. 需求 / 提 Spec** | 主 agent | 边界未决时 `grilling` / `grill-with-docs` → `domain-modeling` → 协议或状态不确定时可用 `prototype` → `to-spec` | 对齐术语，查重并合并/新建 GitHub Spec（含验收标准、Out of Scope、测试 seam）；长期决策标「待提 ADR」。 |
| **B. 架构 / 拆 Ticket** | 主 agent | `codebase-design` → `to-tickets` | Tickets（含阻塞边与父子关系）确认后再发布；对新决策起草 `docs/adr/` 或 `GLOSSARY.md` 提案，确认后再写入。 |
| **C. 实现与单测** | 开发 agent（`codex` CLI `-s workspace-write` 优先，其次 `self` 子代理） | `codebase-design` → `tdd`（修 Bug 用 `diagnosing-bugs`） | 隔离 worktree 临时分支；最小改动 + 穿过窄接口（seam）的行为单测，返回改动摘要与测试输出。 |
| **D. 独立双轴审查** | 独立审查子代理 | `code-review` | Standards 轴读 [CODING_STANDARDS.md](CODING_STANDARDS.md)（含第 4 节纯净审计 A–E），Spec 轴读关联 Issue；输出 Blocking / Non-blocking / 结论，严禁自审。 |
| **E. 验证与 PR 交付** | 主 agent / 测试代理 | `pr` | `npm run verify` + CI 全绿；MCP 工具契约/传输变更附真实 `stdio` 调用输出；优先按 `.github/pull_request_template.md` + `pr` 回写 `Code Review`、`ADR/文档同步`，关联 Issue 逐行纯文本写 `Closes #<id>`。 |
| **F. 复盘** | 主 agent | `retro` | 重复犯错、CI 失败、人工纠正或高成本任务触发；将教训下沉为确定性检查或删减冗余规则。 |

**Smart Zone**：Spec 冻结后执行 `/compact`。每张 Ticket 使用全新 agent 上下文和独立 worktree，通过 Issue、commit 和文件路径交接。

> 技能目录：`~/.gemini/config/skills/<skill>/SKILL.md`（单点源 `~/.local/share/agent-skills/mattpocock-skills/skills/`）。其中 `ask-matt`、`grill-me`、`grill-with-docs`、`handoff`、`implement`、`implement-spec`、`improve-codebase-architecture`、`retro`、`setup-matt-pocock-skills`、`teach`、`to-questionnaire`、`to-spec`、`to-tickets`、`triage`、`wait-what`、`wayfinder` 设了 `disable-model-invocation: true`，不会自动注入 `<skills>`，**必须手动 `read_file` 读取后再执行**；派 `codex` CLI（本机已安装）时把对应步骤与 `CODING_STANDARDS.md` 路径写入 prompt。

## 角色、分支与长期事实

- **主 agent（Antigravity）**：负责需求对齐、拆解、派单、汇总实证、审查验收、PR 合入与清理，不亲自承担大段实现。
- **分支**：远程仅留 `main`；临时 PR 分支合入后自动删远程与本地引用。用户确认的纯文档微调可直接简洁提交 `main`。
- **SSOT 与防漂移**：长期事实放 `GLOSSARY.md` 与 `docs/`（含 `docs/adr/`）；过程契约与想法放 GitHub Issues（不建 `.scratch/`；类型标签：`spec`/`ticket`/`bug`/`enhancement`/`refactor`/`chore`；状态标签：`ready-for-agent`/`in-progress`/`blocked`/`needs-human`）。实现偏离设计时，同一 PR 回写受影响文档/ADR。

## 验证坑位、合入门禁与清理

- **本地验证与冒烟**：唯一本地门禁 `npm run verify`（`check:docs` → 零警告类型感知 `lint` → `typecheck` → `test:coverage` → `build` → `test:stdio` → `test:pack`），另配 `npm run check:audit` 审计依赖漏洞。
- **Worktree 依赖**：改动 `package.json` 或锁文件时须独立 `npm ci`，禁止共享 `node_modules` 软链。否则验证前可临时 `ln -s <主仓>/node_modules node_modules`，结束立即 `rm node_modules`（禁止用 `rm -rf`）。
- **自动合入门禁（全过即自动 squash 合入并清理，任一不满足贴 `needs-human`）**：
  1. `npm run verify`（零报警 lint：0 errors / 0 warnings）与 CI 全绿；
  2. 记录真实 MCP `stdio` 调用验证输出；
  3. 独立双轴 `code-review`（含纯净审计 A–E）无阻塞项，未跳过任何必需审查或冒烟；
  4. `Door: two-way` 且 `Blast Radius` 低且可控（权限、向模型传递数据、缓存/数据清理、宿主注入四类变更即使不破坏接口也属高风险，强制人工合入）；
  5. 无标识 / 配置前缀 / 对外工具契约破坏性变更，涉及长期决策时已同步 `docs/adr/` 或文档提案。
- **合入后清理**：若分支挂在 worktree 中，先 `rm node_modules` 断开软链 → `git worktree remove` → `git branch -D`（再 `gh pr merge --squash`）；否则直接 `gh pr merge --squash --delete-branch` → `git worktree prune` → `git fetch --prune origin` → `git pull --ff-only origin main` → 清理临时产物。

## 长期资产索引

- 领域词汇表：[GLOSSARY.md](GLOSSARY.md)
- 架构设计：[docs/architecture.md](docs/architecture.md)
- 编码规范与纯净审计：[CODING_STANDARDS.md](CODING_STANDARDS.md)
- 架构决策记录：[docs/adr/README.md](docs/adr/README.md)
- Issue / PR 模板：[Issue 模板](.github/ISSUE_TEMPLATE/) · [PR 模板](.github/pull_request_template.md)
- CI 工作流：[.github/workflows/ci.yml](.github/workflows/ci.yml)
- 自动发布与发版清单：[.github/workflows/release.yml](.github/workflows/release.yml) · [CHANGELOG.md](CHANGELOG.md)（发版同步 `package.json`、`src/core/meta.ts`、`CHANGELOG.md` 后推 `v*` tag 走 OIDC）
