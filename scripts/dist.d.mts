declare module "*/dist/core/http.js" {
  export const assertHttpOk: typeof import("../src/core/http.js").assertHttpOk;
}

declare module "*/dist/server.js" {
  export const createSearchMesh: typeof import("../src/server.js").createSearchMesh;
}
