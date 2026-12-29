# 贡献指南

感谢参与 `searchmesh-mcp` 建设。提交改动前请先阅读仓库根目录的 [AGENTS.md](./AGENTS.md) 与 [CODING_STANDARDS.md](./CODING_STANDARDS.md)。

## 开发环境

- Node.js `>= 20.19.0`
- 安装依赖：`npm ci`
- 本地环境变量示例：参考 [`.env.example`](./.env.example)（服务不会自动加载 `.env`，请通过 `node --env-file=.env`、shell `export` 或 MCP 客户端 `env` 注入；切勿提交真实密钥）
- 启用 `pre-push` 校验：`git config core.hooksPath .githooks`（推送前运行 `check:docs` + `lint` + `typecheck`）
- 完整门禁：`npm run verify`
- 依赖漏洞审计：`npm run check:audit`

## 提交流程

1. 先新建或关联 GitHub Issue（使用 [Issue 模板](./.github/ISSUE_TEMPLATE/)），写清问题背景、期望行为与验收标准。
2. 从 `main` 切出短期临时分支提交改动（请勿直推 `main`）。
3. 遵守 [CODING_STANDARDS.md](./CODING_STANDARDS.md) 的架构、安全、类型规范与纯净审计（A–E），术语对齐 [GLOSSARY.md](./GLOSSARY.md)。
4. 穿过现有窄接口（`SearchMesh`、适配器契约、SSRF/代理测试）补充行为测试；严禁提交 `.env`、真实 API Key 或个人环境地址。
5. 提交 PR 前确保 `npm run verify` 与 `npm run check:audit` 全绿，并完整填写 [PR 模板](./.github/pull_request_template.md)（含风险评估 `Merge Danger`、验证证据与审查结论）。

## 新增内置 Provider

- 在 `src/providers/search/` 或 `src/providers/fetch/` 实现 `SearchProvider` / `FetchProvider` 契约。
- 在对应 `index.ts` 注册，并视需要同步默认顺序与 [docs/architecture.md](./docs/architecture.md)。
- 环境变量仅在 `src/core/config.ts` 集中读取与校验；错误信息与工具输出严禁泄露凭证。
- 使用注入的 stub `fetch` 覆盖请求构造、非 2xx 错误映射、超时取消与响应体窄化。

## 开源协议

本项目遵循 MIT 许可证；详见 [LICENSE](./LICENSE)。
