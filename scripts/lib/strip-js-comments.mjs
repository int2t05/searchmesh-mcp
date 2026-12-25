// 剥离 JS/TS 单行与块注释，同时保留单/双引号、嵌套模板字符串与正则字面量。

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "default",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "of",
  "else",
  "do",
]);

function isWordChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function canStartRegex(prevChar, prevWord) {
  if (prevChar === "") return true;
  if ("([,{=:;!&|?+-*%^~<>".includes(prevChar)) return true;
  if (prevChar === "}" && prevWord === "") return true;
  return REGEX_PREV_KEYWORDS.has(prevWord);
}

function tryReadRegexLiteral(source, start) {
  const len = source.length;
  let i = start + 1;
  let inCharClass = false;

  while (i < len) {
    const ch = source[i];
    if (ch === "\n" || ch === "\r") {
      return null;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
    } else if (ch === "]") {
      inCharClass = false;
    } else if (ch === "/" && !inCharClass) {
      i += 1;
      while (i < len && /[a-z]/i.test(source[i])) {
        i += 1;
      }
      return i;
    }
    i += 1;
  }

  return null;
}

function readTemplateSegment(source, start, templateBraceStack) {
  const len = source.length;
  let i = start;
  let text = "";

  while (i < len) {
    const ch = source[i];
    text += ch;
    i += 1;
    if (ch === "\\" && i < len) {
      text += source[i];
      i += 1;
      continue;
    }
    if (ch === "$" && source[i] === "{") {
      text += "{";
      i += 1;
      templateBraceStack.push(1);
      return { text, nextIndex: i, openedInterpolation: true };
    }
    if (ch === "`") {
      return { text, nextIndex: i, openedInterpolation: false };
    }
  }

  return { text, nextIndex: i, openedInterpolation: false };
}

export function stripJsComments(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  const templateBraceStack = [];
  let prevChar = "";
  let prevWord = "";

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }

    if (ch === "/" && canStartRegex(prevChar, prevWord)) {
      const regexEnd = tryReadRegexLiteral(source, i);
      if (regexEnd !== null) {
        out += source.slice(i, regexEnd);
        i = regexEnd;
        prevChar = "/";
        prevWord = "";
        continue;
      }
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === "\\" && i < len) {
          out += source[i];
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      prevChar = quote;
      prevWord = "";
      continue;
    }

    if (ch === "`") {
      out += ch;
      const segment = readTemplateSegment(source, i + 1, templateBraceStack);
      out += segment.text;
      i = segment.nextIndex;
      prevChar = segment.openedInterpolation ? "{" : "`";
      prevWord = "";
      continue;
    }

    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      } else if (ch === "}") {
        templateBraceStack[templateBraceStack.length - 1] -= 1;
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          out += ch;
          const segment = readTemplateSegment(source, i + 1, templateBraceStack);
          out += segment.text;
          i = segment.nextIndex;
          prevChar = segment.openedInterpolation ? "{" : "`";
          prevWord = "";
          continue;
        }
      }
    }

    if (isWordChar(ch)) {
      const start = i;
      i += 1;
      while (i < len && isWordChar(source[i])) {
        i += 1;
      }
      const word = source.slice(start, i);
      out += word;
      prevWord = word;
      prevChar = word[word.length - 1];
      continue;
    }

    out += ch;
    if (!/\s/.test(ch)) {
      prevChar = ch;
      prevWord = "";
    }
    i += 1;
  }

  return out;
}
