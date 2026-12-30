// 补齐脚本已调用的 TypeScript 内部 API 声明；升级 TypeScript 主版本时需同步复核。
import "typescript";

declare module "typescript" {
  function isInExpressionContext(node: Node): boolean;
  function skipOuterExpressions(node: Expression, kinds?: OuterExpressionKinds): Expression;
  function skipOuterExpressions(node: Node, kinds?: OuterExpressionKinds): Node;
}
