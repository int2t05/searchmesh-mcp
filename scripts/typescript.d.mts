import "typescript";

declare module "typescript" {
  function isInExpressionContext(node: Node): boolean;
  function skipOuterExpressions(node: Expression): Expression;
  function skipOuterExpressions(node: Node): Node;
}
