// 供 build 前（如 pre-push / verify 的 typecheck 阶段）无 dist/ 时解析冒烟脚本动态导入。
declare module "*/dist/core/http.js" {
  export const assertHttpOk: typeof import("../src/core/http.js").assertHttpOk;
}

declare module "*/dist/server.js" {
  export const createSearchMesh: typeof import("../src/server.js").createSearchMesh;
}
