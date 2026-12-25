# searchmesh-mcp

统一 Search + Fetch 的多引擎聚合 MCP 服务：免费/付费混编、自动降级、跨引擎去重融合与插件化 Provider 协议。

> 当前处于项目地基初始化与需求对齐阶段，核心业务功能尚未实现。

## 本地开发与门禁

```bash
npm install
npm run verify
```

`npm run verify` 会依次运行：`check:docs`（Markdown 相对死链与退役标识校验）→ `lint`（零警告）→ `typecheck` → `test` → `build`。

## 协作文档

- [AGENTS.md](AGENTS.md)
- [GLOSSARY.md](GLOSSARY.md)
- [docs/architecture.md](docs/architecture.md)
- [CODING_STANDARDS.md](CODING_STANDARDS.md)
- [docs/adr/README.md](docs/adr/README.md)
