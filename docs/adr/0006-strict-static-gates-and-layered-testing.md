# 最严静态检查、分层测试门禁与发布保护边界

在不改变对外 MCP 工具契约与运行时依赖集合、不引入运行时膨胀的前提下，采用分层的静态检查、测试门禁与供应链加固策略：

- **最严静态检查（延续既有生态，不迁移 Biome）**：保持 ESLint 10 + TypeScript 6 + Vitest 5 技术栈。主源码与测试启用 TypeScript 最严编译标志与 ESLint `strictTypeChecked` + `stylisticTypeChecked`（`--max-warnings 0`）；`scripts/` 下的 `.mjs` 维护与冒烟脚本通过独立 `tsconfig.scripts.json` 启用 `allowJs` + `checkJs` + `strict`（并用 `files` 显式列出存在同名 `.d.mts` 的脚本防遮蔽）。
- **核心模块独立覆盖率与精简死分支**：全仓覆盖率阈值（`97/95/95/97`）外，对 8 个安全与配置核心模块（`ip`、`ssrf`、`proxy`、`errors`、`url`、`http`、`config`、`extras`）独立锁定 `branches >= 95%`、`lines >= 98%`、`functions >= 95%`，避免高适配器覆盖率掩盖安全死角；前置校验已覆盖的不可达防御分支应直接精简，并确保真实边界（如 `node:net` 的 `%zone` 放行行为）由入口显式守卫。
- **分层执行节奏与 `devDependencies` 隔离**：新增测试工具（`fast-check`、`@stryker-mutator/core`、`@stryker-mutator/vitest-runner`）精确锁版并严格限定于 `devDependencies`；`test:pack` 校验打包白名单、`dist/` 运行时导入均声明于 `dependencies` 且解包 `stdio` 正常启动（运行时依赖集合零新增由 PR diff 与审查核验）。
  - **PR 必跑（`npm run verify` + CI）**：最严 `tsconfig` / ESLint / `checkJs`、`check:boundaries`、8 模块覆盖率门槛、固定 seed `fast-check`（`numRuns: 200`、零外网）、扩面 `check:docs` 跳测 AST 守卫、`build`、`test:stdio`（含 `HTTPS CONNECT` 与异常解压/畸形响应）、`test:pack`、`npm run check:audit`、Node 20/22/24 Ubuntu 与 Node 24 Windows 跨端矩阵（`verify` 超时 8 分钟、`audit` 超时 5 分钟，并发 `group` 与 `codeql.yml` 一致：`ci.yml` 仅在 `pull_request` 取消旧运行，`codeql.yml` 在非 `main` 分支取消）、CodeQL 与 `llm-review`。
  - **每周定时 + 手动（不阻塞普通 PR）**：Stryker 变异测试聚焦 6 个安全核心模块（`ip`、`ssrf`、`proxy`、`errors`、`url`、`extras`），门槛 `break: 85`；CodeQL 每周全库扫描。
  - **仅手动触发（零 PR 成本、无默认定时）**：`smoke:live` 通过 `dist/index.js` MCP `stdio` 接口按已配置凭证动态探测对应 **Provider**（`web_search` 使用 `max_results: 1`，`web_fetch` 使用 `https://example.com/` 与 `max_chars: 1000`），校验契约、**Provider Extras** 与零凭证泄漏。
- **供应链与发布环境保护**：GitHub Actions 全部固定至完整 commit SHA 并声明最小 `permissions` 与 `timeout-minutes`。仓库已预建限定仅 `v*` tag 部署的 `npm-release` GitHub Environment，但 **`release.yml` 暂未绑定 `environment: npm-release`**（继续沿用无 Environment 绑定的 OIDC Trusted Publishing）：新增 `environment:` 会把 GitHub Actions OIDC JWT 的 `sub` claim 切换为环境格式，必须先在 `npmjs.com` Trusted Publishers 中将 `Environment name` 逐字设为 `npm-release` 后再绑定工作流，否则下次 `v*` 发布将因 claim 不匹配失败。
- **仓库级门禁现实约束**：`main` 分支保护已开启 `strict: true`、`enforce_admins: true`、`required_linear_history: true`、`required_conversation_resolution: true` 及 7 项必过检查（`verify (20)`、`verify (22)`、`verify (24)`、`verify (24, windows-latest)`、`audit`、`llm-review`、`Analyze (javascript-typescript)`）。单人维护期间不强开 `required_pull_request_reviews`（GitHub 禁止自批 PR 会导致死锁），`npm-release` 人工审批暂不开启以避免额外手动摩擦；未配置本地 GPG/SSH 签名密钥前不强开 `required_signatures`。

## Considered Options

- **迁移 ESLint 至 Biome**：格式与 lint 速度更快，但类型感知规则覆盖度弱于 `typescript-eslint` 的 `strictTypeChecked` + `stylisticTypeChecked`，迁移收益低于失去类型感知安全检查的损失。
- **在 PR 阻塞门禁保留 `macos-latest`**：虽然可覆盖 POSIX 文件符号链接分支，但 GitHub 托管 `macos-latest` runner 在该仓库间歇性出现 `steps=0` 排队与超时卡死，阻塞 `main` 并发队列；Node 20/22/24（Ubuntu）已覆盖 POSIX 路径，Node 24（Windows）稳定完成并验证 `junction` 分支，故从 PR 必过矩阵中剔除。
- **在未同步 `npmjs.com` 前直接为 `release.yml` 添加 `environment: npm-release`**：会静默破坏 OIDC `sub` claim 匹配导致下一次 `v*` 发布失败，故先建好环境并留作人工同步后再绑定。
- **在每个 PR 必跑 Stryker 或 `smoke:live`**：Stryker 单轮耗时较长且 `smoke:live` 消耗真实 API 额度并受外部抖动影响，会严重拖慢或污染 PR 门禁；改为周更（Stryker）与仅手动触发（`smoke:live`）兼顾深度与反馈速度。
- **在无第二维护者时强开 PR 审批或 Environment 审批**：GitHub 强制禁止 PR 自批，会导致单人维护流程完全自锁；Environment 审批也会在单人发布时引入额外阻断。待引入第二名维护者后再启用。
- **沿用 `fast-check@5` 并调高仓库 Node 下限**：`fast-check@5` 模块顶层调用 Node 22+ `Iterator.from`，会破坏 CI Node 20 矩阵；选用兼容 Node 20 的 `fast-check@4` 可在不打破现有 `engines` 声明前提下保留同步 `fc.assert` 语义。
- **分层门禁 + 精确锁版的新增测试 `devDependencies` + 分步启用 `npm-release` 环境（采用）**：兼顾最严安全反馈、快速可靠的跨端实证、零运行时膨胀与平滑 OIDC 发布。

## Consequences

- **静态与测试反馈更早更可证伪**：跨平台符号链接、脚本 JSDoc 缺陷、`%zone` 异常与弱断言均在本地/CI/周更分层拦截，不再依赖单一全仓覆盖率均值。
- **CI 成本与本地运行要求清晰**：PR CI 聚焦 Node 20/22/24（Ubuntu）与 Node 24（Windows），消除 macOS runner 间歇性排队卡死；`test:mutation` 受 `@stryker-mutator/*`（`>=22.0.0`）及传递依赖（`@babel/*@8` 声明 `^22.18.0 || >=24.11.0`，`hashery`/`hookified` 声明 `>=22.18`）约束（工作流固定 Node 24），不影响 Node 20 的 `verify` 门禁。
- **后续演进触发点**：维护者在 `npmjs.com` Trusted Publishers 将 `Environment name` 同步设为 `npm-release` 后，再在 `release.yml` 补加 `environment: npm-release`（并同步 `AGENTS.md` 发版提示）；引入第二名维护者后启用 `required_pull_request_reviews` 与 `npm-release` 审批；配置 commit signing key 后启用 `required_signatures`。
