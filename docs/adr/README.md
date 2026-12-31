# Architecture Decision Records (ADR)

仅当决策同时满足以下 **三项准入标准** 时，才在本目录新增编号 ADR（先提案确认后落盘）：

1. **难以逆转**：撤回或迁移成本高；
2. **无上下文会困惑**：只看代码看不出当年为什么这样选择；
3. **存在真实权衡**：至少有两个合理方案，需要记录被否决项与原因。

其余代码偏好写入 [CODING_STANDARDS.md](../../CODING_STANDARDS.md)，机械规则下沉进 ESLint、`scripts/check-docs.mjs` 或 `scripts/check-boundaries.mjs`。

## 索引

- [0001 — 极简工具面与默认回退优先](0001-minimal-tool-surface-and-fallback-first.md)
- [0002 — 零原生依赖与纯内存运行态](0002-zero-native-dependency-memory-state.md)
- [0003 — 隔离式出站代理与直连连接期 DNS 固定](0003-isolated-proxy-and-direct-dns-pinning.md)
- [0004 — 命名空间化强类型 Provider 扩展与默认平衡档](0004-provider-options-and-extras-namespace.md)
- [0005 — 5 域单向依赖与 SearchMesh 注入式深模块边界](0005-five-domain-boundaries-and-deep-mesh.md)
- [0006 — 最严静态检查、分层测试门禁与发布保护边界](0006-strict-static-gates-and-layered-testing.md)
