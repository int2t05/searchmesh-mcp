# 安全政策

## 漏洞上报

如发现安全隐患（如 SSRF 绕过、凭证泄露或传递依赖高危漏洞），请勿直接公开提交 Issue，请通过 [GitHub Security Advisories](https://github.com/int2t05/searchmesh-mcp/security/advisories/new) 私密上报。

上报时请附带：

- 影响范围与受影响模块说明。
- 最小复现步骤（请使用占位符，切勿附带真实 API Key）。
- 环境信息（Node.js 版本、代理配置与 MCP 客户端）。

## 安全边界说明

- API Key 与代理 URL 内嵌凭证仅在 `src/core/config.ts` 读取，并在错误消息、启动 stderr 与工具返回中统一脱敏。
- 本地直连抓取（含无代理直连、命中 `NO_PROXY` 与单协议不匹配直连）均在连接期固定 DNS 并逐跳复检重定向；仅实际经 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 出站的请求在本地校验后由代理侧完成最终出站解析。
- 遇 CAPTCHA 或反爬挑战时直接作为降级错误返回，不做绕过。
