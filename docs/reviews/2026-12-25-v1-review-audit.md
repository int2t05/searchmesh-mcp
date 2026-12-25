# 独立双轴审查留痕（v1）

本文记录 `searchmesh-mcp` 在本地 `main`（无远程、未推送）完成的全部独立只读审查轮次、Blocking/Non-blocking 处置结果、高风险人工复核清单与实证门禁输出。

## 审查轮次总览

| 轮次 | 范围 | 审查角色（只读独立代理） | 结论摘要 | 修复提交 |
| --- | --- | --- | --- | --- |
| R1 初始实现双轴审查 | `f5a6e11` → `b2b6fd6` | Standards + Spec 双代理 | Standards：5 Blocking / 6 Non-blocking / 9 Fowler；Spec：4 Blocking / 16 Non-blocking | `0ee2bb6` |
| R2 门禁强化审查 | `606d2fb` → `2dfb74b` | Gate Hardening Reviewer | 0 Blocking / 10 Non-blocking（反假门禁、脚本、依赖与文档准确性） | `7109e45` |
| R3 代理与遗留收口双轴审查 | `7109e45` → `7063908` | Final Standards + Spec 双代理 | Standards：1 Blocking / 11 Non-blocking / 5 Fowler；Spec：2 Blocking / 8 Non-blocking | `7afb0c7` |
| R4 复审确认 | `7063908` → `7afb0c7` | Confirmation Standards + Spec 双代理 | Spec：0 Blocking / 5 Non-blocking；Standards：1 Blocking（测试假阳性）/ 4 Non-blocking / 4 Fowler | `4529a3b` |

> R4 确认 `7afb0c7` 中全部生产代码 Blocking 项均已闭合；唯一剩余 Blocking 为 [ssrf.test.ts](../../tests/core/ssrf.test.ts) 的代理直连 DNS 固定回归测试可被回退分支绕过，已在 `4529a3b` 重写为可证伪的 `ObservingAgent` 断言（验证 `NO_PROXY` 直连、单协议不匹配直连、代理 302 跳转直连与私网拦截/超时均真实进入 `connect.lookup`），并同步收口文档措辞。

## 关键 Blocking 处置矩阵

| 问题 | 所属轮次 | 根因与修复 | 验证证据 |
| --- | --- | --- | --- |
| 错误出口丢失已知凭证脱敏 | R1 | `src/server.ts` / `src/index.ts` 传入空 `secrets`，且正则遗漏 `X-Subscription-Token` / `Authorization` / URL 编码形态；改为复用 `mesh.redactText` 并扩展脱敏模式 | `0ee2bb6`、`tests/cli.test.ts`、`tests/server.test.ts` |
| DNS 校验丢弃 `AbortSignal` 与 IPv6 特殊段漏拦 | R1 | `validateFetchUrl` 忽略 `signal`，`isBlockedIpv6` 漏拦 `::/96`、`::ffff:0:0:0/96`、`100::/64`、`2002::/16`、`64:ff9b:1::/48`、`2001:0::/32`；已补齐超时竞态与全段拦截 | `0ee2bb6`、`tests/core/ssrf.test.ts` |
| `parentSignal` 取消污染熔断器 & `duckduckgo` 反爬误计成功 | R1 | 取消信号未终止路由循环，反爬 202/CAPTCHA 抛 `blocked_url` 触发 `recordSuccess`；改为立即中止并归类 `http_error`（不绕过反爬） | `0ee2bb6`、`tests/core/mesh.test.ts`、`tests/providers/search.test.ts` |
| 启用代理时直连流量丧失连接期 DNS 固定 | R3 | `proxyClient.fetch` 令 `deps.fetch !== globalThis.fetch`，命中 `NO_PROXY` 或单协议不匹配时退回普通 `directAgent`（TOCTOU 窗口重开）；通过 `WeakMap` 元数据与 `shouldUseProxyForUrl` 逐跳复算强制走 `fetchWithPinnedDns` | `7afb0c7`、`4529a3b`、`tests/core/ssrf.test.ts` |
| `NO_PROXY` 含 IPv6 zone id 崩溃或错配 | R3 | `parseIpv6ToBigInt` 未剥离 `%zone`，`fe80::%eth0` 抛 `RangeError` 且 `fe80::1%wlan0` 静默误配；抽取共享严格解析模块 [ip.ts](../../src/core/ip.ts) 精确比对地址与小写 zone | `7afb0c7`、`tests/core/proxy.test.ts` |
| B-1 回归测试为假阳性 | R4 | 原测试仅靠返回 `127.0.0.1` 触发入口预检，删掉 B-1 分支仍通过；改为 mock `undici.Agent` 观察 `connect.lookup` 调用链与 `proxyConnects` 跳数 | `4529a3b`、`tests/core/ssrf.test.ts` |

## 其余已闭合修复

- **Node 代理免 `NODE_USE_ENV_PROXY=1`**：引入纯 JS 零传递依赖 `undici@^7.30.5`（[proxy.ts](../../src/core/proxy.ts)），通过隔离 `EnvHttpProxyAgent` + `Agent` 支持 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`（大小写兼容、`http:`/`https:` 协议、忽略 `socks5://`、IPv4/IPv6 CIDR 与精确 zone id、`FormData`/`Blob` `Content-Type` 保留、`ReadableStream` abort 取消、幂等 `close()`、代理凭证脱敏），不污染 `globalDispatcher`。
- **依赖与运行时对齐**：`package.json` `engines.node` 对齐 `>=20.19.0`；`overrides` 改为 `{ "htmlparser2": "^12.0.0" }`（同主版本对齐 `domutils@4.1.2` / `domhandler@6.0.1` / `domelementtype@3.0.0`），ESM 与 CJS `linkedom` 均验证通过，`npm run check:audit` 为 `found 0 vulnerabilities`。
- **架构与契约去重**：抽取 [meta.ts](../../src/core/meta.ts)、[ip.ts](../../src/core/ip.ts)、[shared.ts](../../src/providers/search/shared.ts)、`formatFetchContent`、`parseHttpUrl`、`buildUndiciRequestInit`、`tests/providers/helpers.ts`；移除死方法 `getSearchProvider`/`getFetchProvider`；修复 `searchFuse`/`searchFallback`/`fetch` await 后 abort 收敛与共享缓存上限；移除 `TRACKING_PARAMS` 中的 `"ref"`；为 `exa`/`deepseek` 注入 `ctx.now`；`brave`/`deepseek`/`searxng`/`duckduckgo` 透传 `site:`/`-site:` 与 `after:`/`df`；`jina` 有 Key 时本地限流提升至 5 QPS。
- **门禁脚本与文档同步**：`tsconfig.eslint.json` 与 `eslint.config.js` 纳入 `vitest.config.ts`；`scripts/check-docs.mjs` 复用 [strip-js-comments.mjs](../../scripts/lib/strip-js-comments.mjs) 并增加 `PACKAGE_VERSION` 与 `package.json` `version` 一致性校验；`scripts/smoke-pack.mjs` 增加 `dist/**/*.js` 运行时依赖边界校验；`scripts/smoke-stdio.mjs` 增加 CJS `linkedom`、离线本地代理（不设 `NODE_USE_ENV_PROXY`）与 `provider === "ssrf_guard"` 断言；同步 [AGENTS.md](../../AGENTS.md)、[GLOSSARY.md](../../GLOSSARY.md)、[README.md](../../README.md) 与 [docs/architecture.md](../architecture.md)。

## 纯净审计（A–E）终态

- **A 溯源残留**：通过。无标签式溯源或过程叙述，正文与注释按主题维度组织。
- **B 装饰与冗余**：基本通过。跨模块重复实现已收拢；保留的微小重复（`proxy.ts` 与 `buildUndiciRequestInit` 的 URL 分支、`shared.ts` 对 `normalizeDomainPattern` 的 scheme 前置 guard）记录于下方低风险清单。
- **C 死内容**：通过。死方法与无消费者导出已清理，枚举与索引双向一致，无死链。
- **D doc/impl 裂隙**：通过。`4529a3b` 已补齐 `ALL_PROXY`“无效或缺失”及“仅实际经代理出站由代理侧解析”两处表述；`env=18`、`tools=3`、`adrs=2`、`version=0.1.0` 由 `check:docs` 确定性拦截。
- **E 语言与平台残留**：通过。中文叙述与英文标识符/专有名词约定一致。

## 高风险人工复核与残留边界（未阻塞）

依据 [AGENTS.md](../../AGENTS.md)，本项目涉及 SSRF 网络抓取、向模型返回数据与凭证脱敏，属 High Risk，以下边界供人工确认：

1. **代理出站 DNS 边界**：实际经 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 出站的请求仅在本机执行 `assertSafePublicUrl` 校验，最终出站 DNS 解析由代理服务器完成（直连、命中 `NO_PROXY` 或单协议不匹配路径均已在连接期固定 DNS）。
2. **`overrides.htmlparser2: "^12.0.0"`**：虽已消除原跨主版本 `domutils` 混用并保持 0 漏洞，仍建议待 `linkedom` 上游跟进后移除 override。
3. **传递依赖 `@hono/node-server@2.2.0`**：由 `@modelcontextprotocol/sdk@1.32.3` 引入并声明 `engines.node >= 22.12.0`；`stdio` 传输路径不加载该模块，但如后续启用 HTTP 传输需关注 Node 版本。
4. **已知低优先级 Non-blocking（非缺陷，暂不投机重构）**：
   - [strip-js-comments.mjs](../../scripts/lib/strip-js-comments.mjs) 对后缀 `++`/`--`、`.return`、`}` 后紧跟 `/` 仍为启发式正则识别；`check-docs.mjs` `stripInlineCode` 未处理反斜杠转义反引号。
   - [shared.ts](../../src/providers/search/shared.ts) 依赖外置 scheme guard，`normalizeDomainPattern` 对无 `://` 的 `mailto:a@b.com` 仍会按 `http://` 解析出 `b.com`。
   - `buildUndiciRequestInit` 在传入带 `Content-Type` 的 `Request` 且 `init.body` 替换为新 `FormData`/`Blob` 时会保留旧请求头。
   - 代理 URL 极短 `username`（如单字符）纳入 `secrets` 时理论上可能误脱敏普通报错文本（当前以防漏密优先）。
   - `smoke-pack.mjs` 运行时导入扫描为正则静态检查，未覆盖 `require`/`createRequire`，且启动测试软链主仓 `node_modules`。

## 实证验证输出（`4529a3b`）

- `npm run verify && npm run check:audit`（退出码 0，Node `v24.21.0`）：
  - `check:docs OK (version=0.1.0, env=18, tools=3, adrs=2)`
  - `eslint . --max-warnings 0`：0 errors / 0 warnings
  - `tsc -p tsconfig.eslint.json --noEmit`：0 errors
  - `vitest run --coverage`：**15 test files / 148 tests passed**；`Stmts 97.93% / Branch 95.77% / Funcs 96.12% / Lines 98.41%`（`ssrf.ts` 行覆盖 `98.66%`、`proxy.ts` 函数覆盖 `100%`）
  - `build`：通过（`dist/index.js` 可执行）
  - `smoke:stdio OK (direct, symlink, eof, linkedom-cjs, proxy, searxng, error-500, slow, big, article, nested, redirect)`
  - `smoke:pack OK (searchmesh-mcp-0.1.0.tgz, files=92, deps=6, providers=10)`
  - `check:audit`：`found 0 vulnerabilities`
- 真实代理 `stdio` 联调（`7afb0c7`，**未设置 `NODE_USE_ENV_PROXY`**，通过本机代理环境变量无 Key 验证）：
  - `jina` `web_fetch` `https://example.com`：661ms、`isError: false`
  - `duckduckgo` `web_search`：915ms、`isError: false`、3 条结果
  - `web_fetch` `http://169.254.169.254/latest/meta-data`：`isError: true`、`provider: "ssrf_guard"`、`reason: "blocked_url"`
  - `stderr` 为空

## 外部条件受限 / 待用户决策项

以下事项无法由本地代理擅自完成，不属遗留代码缺陷：

- **远程仓与 CI 矩阵**：本地暂无 GitHub remote，未执行建仓或 `git push`；Node 20.19+ / 22 实机运行需推送后由 `.github/workflows/ci.yml` 矩阵验证（本机仅装 Node `v24.21.0`）。
- **未在线实测的 Provider**：`brave`（缺有效 `BRAVE_API_KEY`）、`searxng`（仅本地模拟 HTTP 服务与代理冒烟验证，无公网实例 URL）。
- **本地 MCP 客户端接线**：尚未修改用户级 MCP 配置文件。
