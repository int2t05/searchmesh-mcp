import { mkdtempSync, realpathSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const INDEX_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/index.ts");

const originalArgv = [...process.argv];
const originalExitCode = process.exitCode;
const originalExaApiKey = process.env["EXA_API_KEY"];
const tempLinks: string[] = [];

function createIndexSymlink(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "searchmesh-cli-test-"));
  const link = path.join(dir, "searchmesh-mcp");
  tempLinks.push(link);
  let linkPath = link;
  if (process.platform === "win32") {
    // Windows 无特权环境无法建文件软链，改用指向父目录的 junction 模拟别名入口。
    symlinkSync(path.dirname(INDEX_PATH), link, "junction");
    linkPath = path.join(link, path.basename(INDEX_PATH));
  } else {
    symlinkSync(INDEX_PATH, linkPath);
  }
  expect(path.resolve(linkPath)).not.toBe(path.resolve(INDEX_PATH));
  expect(realpathSync(linkPath)).toBe(realpathSync(INDEX_PATH));
  return linkPath;
}

function restoreEnv(): void {
  process.argv.splice(0, process.argv.length, ...originalArgv);
  process.exitCode = originalExitCode;
  if (originalExaApiKey === undefined) {
    delete process.env["EXA_API_KEY"];
  } else {
    process.env["EXA_API_KEY"] = originalExaApiKey;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock("@modelcontextprotocol/sdk/server/stdio.js");
  vi.doUnmock("../src/server.js");
  vi.resetModules();
  restoreEnv();
  let firstError: Error | undefined;
  while (tempLinks.length > 0) {
    const link = tempLinks.pop();
    if (link === undefined) continue;
    try {
      try {
        unlinkSync(link);
      } catch (err) {
        if (!(err !== null && typeof err === "object" && "code" in err && err.code === "ENOENT")) {
          throw err;
        }
      }
      rmdirSync(path.dirname(link));
    } catch (err) {
      firstError ??= err instanceof Error ? err : new Error(String(err));
    }
  }
  if (firstError !== undefined) {
    throw firstError;
  }
});

describe("CLI entrypoint (src/index.ts)", () => {
  it("does not start stdio server when argv[1] is empty or nonexistent", async () => {
    const startSpy = vi.fn(() => Promise.resolve());
    vi.doMock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
      StdioServerTransport: class {
        onmessage?: (message: unknown) => void;
        onerror?: (error: Error) => void;
        onclose?: () => void;
        start = startSpy;
        send = () => Promise.resolve();
        close = () => Promise.resolve();
      },
    }));

    process.argv[1] = "";
    vi.resetModules();
    await import("../src/index.js");
    expect(startSpy).not.toHaveBeenCalled();

    process.argv[1] = path.join(tmpdir(), "searchmesh-does-not-exist-entry.js");
    vi.resetModules();
    await import("../src/index.js");
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("starts MCP server over stdio when invoked via a symlink (npx/global bin) and closes mesh on transport close", async () => {
    const startSpy = vi.fn(() => Promise.resolve());
    const closeSpy = vi.fn(() => Promise.resolve());
    let capturedOnClose: (() => void) | undefined;
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const actualServer = await vi.importActual<typeof import("../src/server.js")>("../src/server.js");
    vi.doMock("../src/server.js", () => ({
      ...actualServer,
      createSearchMesh: (...args: Parameters<typeof actualServer.createSearchMesh>) => {
        const mesh = actualServer.createSearchMesh(...args);
        vi.spyOn(mesh, "close").mockImplementation(closeSpy);
        return mesh;
      },
    }));
    vi.doMock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
      StdioServerTransport: class {
        onmessage?: (message: unknown) => void;
        onerror?: (error: Error) => void;
        onclose?: () => void;
        start = () => {
          capturedOnClose = this.onclose;
          return startSpy();
        };
        send = () => Promise.resolve();
        close = () => Promise.resolve();
      },
    }));

    process.argv[1] = createIndexSymlink();
    vi.resetModules();
    await import("../src/index.js");

    await vi.waitFor(() => {
      expect(startSpy).toHaveBeenCalledTimes(1);
    });
    expect(capturedOnClose).toBeTypeOf("function");
    capturedOnClose?.();
    await vi.waitFor(() => {
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(originalExitCode);
  });

  it("redacts configured secrets and sets exitCode=1 when startup fails after mesh init", async () => {
    const secret = "idx-configured-secret-42";
    const startError = new Error(`connect boom ${secret} Bearer tok-xyz`);
    delete startError.stack;
    const chunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    });
    vi.doMock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
      StdioServerTransport: class {
        onmessage?: (message: unknown) => void;
        onerror?: (error: Error) => void;
        onclose?: () => void;
        start = () => Promise.reject(startError);
        send = () => Promise.resolve();
        close = () => Promise.resolve();
      },
    }));

    process.env["EXA_API_KEY"] = secret;
    process.argv[1] = createIndexSymlink();
    vi.resetModules();
    await import("../src/index.js");

    await vi.waitFor(() => {
      expect(stderrSpy).toHaveBeenCalled();
    });
    const output = chunks.join("");
    expect(output).toContain("searchmesh-mcp failed to start:");
    expect(output).not.toContain(secret);
    expect(output).not.toContain("tok-xyz");
    expect(output).toContain("[REDACTED]");
    expect(process.exitCode).toBe(1);
  });

  it("redacts bearer patterns and handles non-Error throws before mesh init", async () => {
    const chunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    });
    vi.doMock("../src/server.js", () => ({
      PACKAGE_NAME: "searchmesh-mcp",
      createMcpServer: vi.fn(),
      createSearchMesh: () => {
        const thrown: unknown = "early crash Bearer early-secret-99";
        throw thrown;
      },
    }));

    process.argv[1] = createIndexSymlink();
    vi.resetModules();
    await import("../src/index.js");

    await vi.waitFor(() => {
      expect(stderrSpy).toHaveBeenCalled();
    });
    const output = chunks.join("");
    expect(output).toContain("searchmesh-mcp failed to start: early crash Bearer [REDACTED]");
    expect(output).not.toContain("early-secret-99");
    expect(process.exitCode).toBe(1);
  });
});
