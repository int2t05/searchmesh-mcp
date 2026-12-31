# AGENTS.md — searchmesh-mcp

> 统一 Search + Fetch 的多引擎聚合 MCP 服务（TypeScript ESM + Node ≥ 20.19.0，免费/付费混编、报错回退、RRF 融合与插件化 Provider 协议）。

## 按风险选流程（各档均遵守合入门禁）

| 分级 | 范围 | 流程 |
|---|---|---|
| Lite | 错字、边界明确的局部逻辑修复 | Issue 写清验收，免独立 Spec 和拆票，从 C 开始 |
| Standard | 常规功能、Provider 接入、重构 | 完整 A–E，按事件触发 F |
| High Risk | 单向变更、影响大或不明、权限 / 向模型传递数据 / 缓存或数据清理 / 宿主注入（含 SSRF 与凭证边界） | 完整 A–E；有不确定性必做 `prototype`，强制人工合入，建议 `retro` |

## 工作流与技能加载（按阶段先 `read_file` 读取）

**按会话意图双闭环分流**：
- **想法 / Issue 会话**（记录想法、提/改/整理 Issue）：查重代码、现有 Spec 与 Open Issues（优先归入现有 Spec，同模块多张散票主动合并为 Spec）→ 边界未决必读 `grilling` 分轮提问 → 落盘/拆票/整理前**必先 `read_file` 读取 `to-spec` / `to-tickets`（整理存量必读 `triage`）**并优先套用 `.github/ISSUE_TEMPLATE/` → 自动新建/更新/合并 Issue 并回贴「Issue 闭环状态」（新建 / 更新 / 关联 / 待提 ADR），不改业务代码。
- **开发 / PR 会话**（实现 Issue、修 Bug、重构、提 PR）：按风险档执行下表 A–E（事件触发 F）。

| 阶段 | 负责角色 | 必加载技能（按序） | 完成标准 |
|---|---|---|---|
| **A. 需求 / 提 Spec** | 主 agent | 边界未决时 `grilling` / `grill-with-docs` → `domain-modeling` → 协议或状态不确定时可用 `prototype` → `to-spec` | 冻结前对齐术语，查重并合并/新建 GitHub Spec（含验收标准、Out of Scope、测试 seam）；长期决策标「待提 ADR」。 |
| **B. 架构 / 拆 Ticket** | 主 agent | `codebase-design` → `to-tickets` | Tickets（含阻塞边与父子关系）确认后再发布；对新决策起草 `docs/adr/` 或 `GLOSSARY.md` 提案，确认后再写入。 |
| **C. 实现与单测** | 开发 agent（`codex` CLI `-s workspace-write` 优先，其次 `self` 子代理） | `codebase-design` → `tdd`（修 Bug 用 `diagnosing-bugs`） | 隔离 worktree 临时分支；最小改动 + 穿过窄接口（seam）的行为单测。 |
| **D. 独立双轴审查** | 独立审查子代理 | `code-review` | Standards 轴读 [CODING_STANDARDS.md](./CODING_STANDARDS.md)（含第 4 节纯净审计 A–E），Spec 轴读关联 Issue；输出 Blocking / Non-blocking / 结论，严禁自审。 |
| **E. 验证与 PR 交付** | 主 agent / 测试代理 | `pr` | `npm run verify` + CI 全绿；MCP 工具契约/传输变更附真实 `stdio` 调用输出；按 [.github/pull_request_template.md](./.github/pull_request_template.md) + `pr` 回写 `Code Review`、`ADR / 长期文档同步`，关联 Issue 逐行纯文本写 `Closes #<id>`。 |
| **F. 复盘** | 主 agent | `retro` | 重复犯错、CI 失败、人工纠正或高成本任务触发；将教训下沉为确定性检查或删减冗余规则。 |

Spec 冻结后建议用户执行 `/compact`。每张 Ticket 使用全新 agent 上下文和独立 worktree，通过 Issue、commit 和文件路径交接。开发子代理单 PR 内可持久复用（大返工 >3 轮或换票重开）；审查子代理首轮必全新只读上下文，仅小修可复用核销，交接以 diff/commit 为准。

> 技能目录：`~/.gemini/config/plugins/mattpocock-skills/skills/<skill>/SKILL.md`（通用写作/审计等补充技能在 `~/.gemini/config/skills/<skill>/SKILL.md`）。其中 `ask-matt`、`grill-me`、`grill-with-docs`、`handoff`、`implement`、`implement-spec`、`improve-codebase-architecture`、`retro`、`setup-matt-pocock-skills`、`teach`、`to-questionnaire`、`to-spec`、`to-tickets`、`triage`、`wait-what`、`wayfinder` 设了 `disable-model-invocation: true`，不会自动注入 `<skills>`，**必须手动 `read_file` 读取后再执行**；派 `codex` CLI 时把对应步骤与 `CODING_STANDARDS.md` 路径写入 prompt。

## 角色、分支与长期事实

- **主 agent（Antigravity）**：拆解、派单、汇总实证、审查验收、PR 合入与清理，不亲自承担大段实现。
- **分支**：远程仅留 `main`；临时 PR 分支合入后自动删远程与本地引用。已启用 `main` 分支保护，统一走 PR。
- **SSOT 与防漂移**：长期文档放 `GLOSSARY.md` 与 `docs/`（含 `docs/adr/`）；开发过程（Spec/Ticket/验收）放 GitHub Issues（不建 `.scratch/`；类型标签：`spec`/`ticket`/`bug`/`enhancement`/`refactor`/`chore`；状态标签：`ready-for-agent`/`in-progress`/`blocked`/`needs-human`）。实现偏离设计时，同一 PR 回写受影响文档/ADR。

## 验证坑位、合入门禁与清理

- **本地验证与冒烟**：唯一本地门禁 `npm run verify`（`check:docs` → `check:boundaries`（AST 自检与源码扫描）→ 零警告类型感知 `lint` → `typecheck` → `test:coverage` → `build` → `test:stdio` → `test:pack`），另配 `npm run check:audit` 审计依赖漏洞。新克隆仓库执行 `git config core.hooksPath .githooks` 启用轻量 `pre-push` 静态校验（`check:docs` + `lint` + `typecheck`）。
- **Worktree 依赖**：改动 `package.json` 或锁文件时须独立 `npm ci`，禁止共享 `node_modules` 联接/软链；否则验证前可临时 `mklink /J node_modules <主仓>/node_modules`（macOS/Linux 用 `ln -s`），结束立即 `rmdir node_modules` / `rm node_modules`（禁止用 `rm -rf`）。增删 npm 依赖须显式加 `--registry=https://registry.npmjs.org`（防镜像源污染 `package-lock.json`）。
- **PR 拆分与堆叠**：云端 `llm-review` 单 PR diff 默认上限 `1000000` 字符（排除锁文件、覆盖率/构建/发布产物与静态资源，可经 `LLM_REVIEW_MAX_DIFF_CHARS` 覆盖）；Stacked PR 合入删父分支前须先把子 PR base 切回 `main`，防 GitHub 自动关闭子 PR。
- **Codex CLI 沙箱**：Windows 沙箱可能无法拉起子进程（`spawn EPERM`），改完即交主环境跑 `npm run verify`。
- **自动合入门禁（全过即自动 squash 合入，否则贴 `needs-human`）**：
  1. `npm run verify`（零报警 lint：0 errors / 0 warnings）与 CI（Node 20 / 22 / 24 Ubuntu + Node 24 Windows + `audit` + CodeQL `Analyze (javascript-typescript)`）全绿；
  2. 记录真实 MCP `stdio` 调用验证输出（工具契约、传输或运行态变更时必附）；
  3. 云端 CI `llm-review`（对所有 PR 触发，含 fork 贡献者；配齐 `LLM_REVIEW_*` Secrets 后方可放行，未配置时同样 fail-closed 报错）与独立双轴 `code-review`（含纯净审计 A–E）无阻塞项，未跳过任何必需审查或冒烟；
  4. `Door: two-way` 且 `Blast Radius` 低且可控。权限、向模型传递数据、缓存/数据清理、宿主注入四类变更即使不破坏接口也属高风险，强制人工合入；
  5. 无标识 / 配置前缀 / 对外工具契约破坏性变更，涉及长期决策时已同步 `docs/adr/` 或文档提案。
- **合入后清理**：若分支挂在 worktree 中，先断 `node_modules` 联接/软链 → `git worktree remove` → `git branch -D`（再 `gh pr merge --squash`）；否则直接 `gh pr merge --squash --delete-branch` → `git worktree prune` → `git fetch --prune origin` → `git pull --ff-only origin main` → 清理临时产物。

## 硬边界与索引

机械守卫见 [check-docs.mjs](./scripts/check-docs.mjs)，正反例见 [check-docs.test.ts](./tests/scripts/check-docs.test.ts)，运行 `npm run check:docs`；云端 PR 审查脚本见 [ci-llm-review.mjs](./scripts/ci-llm-review.mjs) 与 [ci-llm-review.test.ts](./tests/scripts/ci-llm-review.test.ts)。

- 保留 [LICENSE](./LICENSE) 中 `int2t05` MIT 版权声明；保持 `main` 受保护。
- 索引：[GLOSSARY.md](./GLOSSARY.md) · [docs/adr/](./docs/adr/README.md) · [docs/architecture.md](./docs/architecture.md) · [CODING_STANDARDS.md](./CODING_STANDARDS.md) · [CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md) · [Issue 模板](./.github/ISSUE_TEMPLATE/) · [PR 模板](./.github/pull_request_template.md) · [CI 工作流](./.github/workflows/ci.yml) · [手动巡检 `smoke:live`](./.github/workflows/smoke-live.yml) · [CodeQL 工作流](./.github/workflows/codeql.yml) · [PR 审查](./.github/workflows/pr-review.yml) · [深模块周报](./.github/workflows/deep-module-audit.yml) · [变异测试](./.github/workflows/mutation.yml) · [发布工作流](./.github/workflows/release.yml) · [CHANGELOG.md](./CHANGELOG.md)（发版同步 `package.json`、`src/core/meta.ts`、`CHANGELOG.md` 后推 `v*` tag 走 OIDC）
