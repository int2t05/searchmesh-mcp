// 静态 AST 表达式求值工具：供 check-docs.mjs 与 check-boundaries.mjs 复用，防括号/类型断言/拼接/模板字面量绕过。
import ts from "typescript";

export function unwrapExpr(expr) {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

export function staticValue(expr) {
  const unwrapped = unwrapExpr(expr);
  if (ts.isNumericLiteral(unwrapped)) return Number(unwrapped.text);
  if (unwrapped.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (unwrapped.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (unwrapped.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = staticValue(unwrapped.left);
    const right = staticValue(unwrapped.right);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  if (ts.isTemplateExpression(unwrapped)) {
    let text = unwrapped.head.text;
    for (const span of unwrapped.templateSpans) {
      const value = staticValue(span.expression);
      if (value === undefined) return undefined;
      text += value + span.literal.text;
    }
    return text;
  }
  return undefined;
}

export function staticString(expr) {
  const value = staticValue(expr);
  return typeof value === "string" ? value : null;
}
