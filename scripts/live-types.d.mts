// 避免同名 smoke-live.d.mts 遮蔽 tsconfig.scripts.json 对 scripts/smoke-live.mjs 的 checkJs 检查。
declare module "*/scripts/smoke-live.mjs" {
  export type LiveTargetKind = "search" | "fetch";
  export interface LiveTarget {
    kind: LiveTargetKind;
    providerId: string;
  }
  export function selectConfiguredLiveTargets(env: Record<string, string | undefined>): LiveTarget[];
  export function assertNoCredentialLeak(value: unknown, secrets: readonly string[]): void;
  export function validateLiveToolResponse(
    kind: LiveTargetKind,
    providerId: string,
    payload: unknown,
    secrets: readonly string[],
  ): void;
}
