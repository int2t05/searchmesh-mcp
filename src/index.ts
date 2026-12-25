#!/usr/bin/env node
/**
 * searchmesh-mcp CLI 与库入口：通过 stdio 传输暴露 MCP Server，严禁向 stdout 写入非协议输出。
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { redactSecrets } from "./core/errors.js";
import { createMcpServer, createSearchMesh } from "./server.js";

export { createDefaultRegistry } from "./providers/index.js";
export {
  PACKAGE_NAME,
  createMcpServer,
  createSearchMesh,
  type CreateSearchMeshOptions,
} from "./server.js";

let redact = (text: string): string => redactSecrets(text, []);

async function main(): Promise<void> {
  const mesh = createSearchMesh();
  redact = (text: string): string => mesh.redactText(text);
  const server = createMcpServer(mesh);
  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void mesh.close().catch(() => undefined);
  };
  await server.connect(transport);
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) {
    return false;
  }
  try {
    // 兼容 npx 与全局安装产生的软链入口路径。
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  }
}

if (isDirectExecution()) {
  main().catch((err: unknown) => {
    const raw = err instanceof Error ? (err.stack ?? err.message) : String(err);
    process.stderr.write(`searchmesh-mcp failed to start: ${redact(raw)}\n`);
    process.exitCode = 1;
  });
}
