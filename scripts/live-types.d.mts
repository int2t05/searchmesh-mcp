declare module "*/scripts/smoke-live.mjs" {
  type Kind = "search" | "fetch";
  export function selectConfiguredLiveTargets(env: NodeJS.ProcessEnv): { kind: Kind; providerId: string }[];
  export function validateLiveToolResponse(
    kind: Kind,
    providerId: string,
    payload: unknown,
    secrets: readonly string[],
  ): void;
}
