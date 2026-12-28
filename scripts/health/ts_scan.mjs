/**
 * Zero-dependency TypeScript / TSX lexical & structural scanner.
 * Extracts control-flow branches, React hooks (useState/useRef/useEffect),
 * and imports separated into all imports vs runtime-only imports (stripping `import type`).
 */
const EXPR_START_KW = new Set([
  "return", "throw", "case", "default", "yield", "await", "typeof", "void", "delete", "in", "of", "instanceof", "new", "else", "do", "export",
]);
const EXPR_START_PUNC = new Set([
  "(", "[", "{", ",", ";", ":", "=", "?", "!", "~", "+", "-", "*", "%", "**", "&", "|", "^", "&&", "||", "??",
  "==", "===", "!=", "!==", "<", "<=", ">", ">=", "<<", ">>", ">>>", "=>", "...",
  "+=", "-=", "*=", "/=", "%=", "&&=", "||=", "??=", "&=", "|=", "^=",
]);
const BRANCH_KW = new Set(["if", "for", "while", "do", "switch", "case", "catch"]);
const MULTI_PUNCS = [
  "...", "===", "!==", ">>>", "&&=", "||=", "??=", "<<=", ">>=", "**=",
  "=>", "&&", "||", "??", "?.", "==", "!=", "<=", ">=", "++", "--",
  "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**",
];

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 128;
}
function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}
const isWs = (ch) => ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
const canStartExpr = (prev) => !prev || (prev.type === "punc" ? EXPR_START_PUNC.has(prev.value) : prev.type === "id" && EXPR_START_KW.has(prev.value));

function looksLikeJsxStart(src, pos, prev) {
  if (!canStartExpr(prev)) return false;
  const next = src[pos + 1];
  if (!next) return false;
  if (next === ">") return true;
  if (!isIdentStart(next)) return false;
  let j = pos + 1;
  while (j < src.length && (isIdentPart(src[j]) || src[j] === "." || src[j] === "-" || src[j] === ":")) j++;
  const tagName = src.slice(pos + 1, j);
  let k = j;
  while (k < src.length && isWs(src[k])) k++;
  const after = src[k];
  if ((tagName === "const" && k > j && isIdentStart(src[k] || "")) || after === "," || after === "=") return false;
  if (src.slice(k, k + 7) === "extends" && !isIdentPart(src[k + 7] || " ")) return false;
  if (after === ">") {
    let m = k + 1;
    while (m < src.length && isWs(src[m])) m++;
    if (src[m] === "(") {
      let depth = 0, p = m;
      while (p < src.length) {
        if (src[p] === "(") depth++;
        else if (src[p] === ")" && --depth === 0) { p++; break; }
        p++;
      }
      while (p < src.length && isWs(src[p])) p++;
      if (src.startsWith("=>", p)) return false;
    }
    return true;
  }
  return (after === "/" && src[k + 1] === ">") || (k > j && (isIdentStart(after || "") || after === "{")) || after === "<";
}

function tryScanRegex(src, pos, startLine) {
  for (let i = pos + 1, inClass = false; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "\\") { i++; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i++;
      while (i < src.length && isIdentPart(src[i])) i++;
      return { end: i, line: startLine };
    }
  }
  return null;
}

function scanQuoted(src, pos, quote, startLine, isTpl = false) {
  let i = pos, line = startLine, val = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      if (src[i + 1] === "\n") line++;
      else if (src[i + 1] === "\r") { line++; if (!isTpl && src[i + 2] === "\n") i++; }
      val += src[i + 1] || "";
      i += 2;
      continue;
    }
    if (ch === quote) return { end: i + 1, line, ended: true, value: val };
    if (isTpl && ch === "$" && src[i + 1] === "{") return { end: i + 2, line, ended: false, value: val };
    if (ch === "\n") line++;
    val += ch;
    i++;
  }
  return { end: i, line, ended: true, value: val };
}

export function tokenizeTS(src, isTsx = false) {
  const tokens = [], stack = [{ kind: "code" }];
  let i = 0, line = 1, prev = null;
  const push = (type, value, tokLine, endLine = tokLine) => (prev = { type, value, line: tokLine, endLine }, tokens.push(prev), prev);
  const skipComment = () => {
    if (src[i] === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      return true;
    }
    if (src[i] === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] === "\n") line++; i++; }
      i += 2;
      return true;
    }
    return false;
  };
  const openJsx = () => {
    if (src[i + 1] === ">") { push("jsx_open", "<>", line); stack.push({ kind: "jsx_children" }); i += 2; return true; }
    if (!isIdentStart(src[i + 1] || "")) return false;
    const openLine = line;
    i++;
    while (i < src.length && (isIdentPart(src[i]) || src[i] === "." || src[i] === "-" || src[i] === ":")) i++;
    push("jsx_open", "<tag", openLine);
    stack.push({ kind: "jsx_tag", genericDepth: 0 });
    return true;
  };
  const pushTemplate = (fromIdx) => {
    const startLine = line, res = scanQuoted(src, fromIdx, "`", line, true);
    line = res.line; i = res.end;
    push("tpl", res.value, startLine, line);
    if (!res.ended) { stack.push({ kind: "template", braceDepth: 0 }); push("punc", "${", line); }
  };

  while (i < src.length) {
    const top = stack[stack.length - 1], ch = src[i];
    if (top.kind === "jsx_children") {
      if (ch === "{") { push("punc", "{", line); stack.push({ kind: "jsx_expr", braceDepth: 0 }); i++; continue; }
      if (ch === "<") {
        if (src[i + 1] === "/") {
          const closeLine = line;
          i += 2;
          while (i < src.length && src[i] !== ">") { if (src[i] === "\n") line++; i++; }
          if (src[i] === ">") i++;
          stack.pop();
          push("jsx_close", "</>", closeLine, line);
          continue;
        }
        if (openJsx()) continue;
      }
      if (ch === "\n") line++;
      i++;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r") { i++; continue; }
    if (ch === "\n") { line++; i++; continue; }
    if (skipComment()) continue;

    if (top.kind === "jsx_tag") {
      if (ch === "<") { top.genericDepth++; i++; }
      else if (ch === ">") { if (top.genericDepth > 0) top.genericDepth--; else top.kind = "jsx_children"; i++; }
      else if (ch === "/" && src[i + 1] === ">" && top.genericDepth === 0) { stack.pop(); push("jsx_close", "/>", line); i += 2; }
      else if (ch === "{") { push("punc", "{", line); stack.push({ kind: "jsx_expr", braceDepth: 0 }); i++; }
      else if (ch === '"' || ch === "'") { const res = scanQuoted(src, i + 1, ch, line); line = res.line; i = res.end; }
      else i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const startLine = line, res = scanQuoted(src, i + 1, ch, line);
      line = res.line; i = res.end;
      push("str", res.value, startLine, line);
      continue;
    }
    if (ch === "`") { pushTemplate(i + 1); continue; }
    if (ch === "}") {
      if (top.kind === "template" && top.braceDepth === 0) { stack.pop(); pushTemplate(i + 1); continue; }
      if (top.kind === "jsx_expr" && top.braceDepth === 0) { stack.pop(); push("punc", "}", line); i++; continue; }
      if (top.braceDepth > 0) top.braceDepth--;
      push("punc", "}", line); i++; continue;
    }
    if (ch === "{") {
      if (top.kind === "template" || top.kind === "jsx_expr") top.braceDepth++;
      push("punc", "{", line); i++; continue;
    }
    if (isTsx && ch === "<" && looksLikeJsxStart(src, i, prev) && openJsx()) continue;
    if (ch === "/" && canStartExpr(prev)) {
      const re = tryScanRegex(src, i, line);
      if (re) { push("regex", "/re/", line); i = re.end; continue; }
    }
    if ((ch >= "0" && ch <= "9") || (ch === "." && src[i + 1] >= "0" && src[i + 1] <= "9")) {
      const start = i++;
      while (i < src.length && (isIdentPart(src[i]) || src[i] === ".")) i++;
      push("num", src.slice(start, i), line);
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i++;
      while (i < src.length && isIdentPart(src[i])) i++;
      push("id", src.slice(start, i), line);
      continue;
    }
    const matched = MULTI_PUNCS.find((op) => src.startsWith(op, i));
    if (matched) { push("punc", matched, line); i += matched.length; continue; }
    push("punc", ch, line); i++;
  }
  return tokens;
}

function buildPairMap(tokens) {
  const pairs = new Int32Array(tokens.length).fill(-1), stack = [];
  const openFor = { "}": "{", ")": "(", "]": "[" };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "punc") continue;
    if (t.value === "{" || t.value === "(" || t.value === "[") stack.push(i);
    else if (openFor[t.value]) {
      for (let s = stack.length - 1; s >= 0; s--) {
        if (tokens[stack[s]].value === openFor[t.value]) {
          const open = stack[s];
          stack.length = s;
          pairs[open] = i; pairs[i] = open;
          break;
        }
      }
    }
  }
  return pairs;
}

function skipTypeArgs(tokens, idx) {
  if (tokens[idx]?.type !== "punc" || tokens[idx].value !== "<") return idx;
  let depth = 0;
  for (let i = idx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "punc") continue;
    if (t.value === "<") depth++;
    else if (t.value === ">" || t.value === ">>" || t.value === ">>>") {
      depth -= t.value.length;
      if (depth <= 0) return i + 1;
    } else if ((t.value === ";" || t.value === "{" || t.value === "}") && depth === 0) return idx;
  }
  return idx;
}

function countBranches(tokens, fromIdx, toIdx) {
  let branches = 0;
  for (let i = fromIdx; i <= toIdx; i++) {
    const t = tokens[i], prev = tokens[i - 1], next = tokens[i + 1];
    if (t.type === "id" && BRANCH_KW.has(t.value)) {
      if ((prev?.type === "punc" && prev.value === ".") || (next?.type === "punc" && next.value === ":" && t.value !== "case")) continue;
      branches++;
    } else if (t.type === "punc" && t.value === "?") {
      if (next?.type === "punc" && (next.value === ":" || next.value === "," || next.value === ")")) continue;
      branches++;
    }
  }
  return branches;
}

function extractHooks(tokens, pairs) {
  const names = new Map([["useState", "states"], ["useRef", "refs"], ["useEffect", "effects"]]);
  const counts = { states: 0, refs: 0, effects: 0 };
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === "id" && tokens[i].value === "import") {
      let j = i + 1;
      if (tokens[j]?.type === "id" && tokens[j].value === "type") continue;
      while (j < tokens.length && tokens[j].value !== ";" && tokens[j].value !== "from") {
        if (tokens[j].type === "punc" && tokens[j].value === "{" && pairs[j] > j) {
          for (let k = j + 1; k < pairs[j]; k++) {
            if (tokens[k].type === "id" && names.has(tokens[k].value) && tokens[k + 1]?.type === "id" && tokens[k + 1].value === "as" && tokens[k + 2]?.type === "id") {
              names.set(tokens[k + 2].value, names.get(tokens[k].value));
            }
          }
          j = pairs[j];
        }
        j++;
      }
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], field = t.type === "id" && names.get(t.value);
    if (!field || (tokens[i - 1]?.type === "id" && tokens[i - 1].value === "function")) continue;
    const after = skipTypeArgs(tokens, i + 1);
    if (tokens[after]?.type === "punc" && tokens[after].value === "(") counts[field]++;
  }
  return counts;
}

function isRuntimeClause(tokens, pairs, start, end) {
  let j = start;
  if (tokens[j]?.type === "id" && tokens[j].value === "type" && !(tokens[j + 1]?.type === "id" && tokens[j + 1].value === "from")) return false;
  for (; j < end; j++) {
    const tk = tokens[j];
    if (tk.type === "punc" && tk.value === "{" && pairs[j] > j) {
      let atItem = true;
      for (let k = j + 1; k < pairs[j]; k++) {
        const it = tokens[k];
        if (it.type === "punc" && it.value === ",") { atItem = true; continue; }
        if (!atItem) continue;
        atItem = false;
        if (it.type === "id" && it.value === "type" && tokens[k + 1]?.type === "id" && tokens[k + 1].value !== "as" && tokens[k + 1].value !== ",") { k++; continue; }
        if (it.type === "id") return true;
      }
      j = pairs[j];
    } else if (tk.type === "id" || (tk.type === "punc" && tk.value === "*")) return true;
  }
  return false;
}

function extractImports(tokens, pairs) {
  const specs = [], runtimeSpecs = [];
  const push = (spec, isRuntime) => { specs.push(spec); if (isRuntime) runtimeSpecs.push(spec); };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "id") continue;
    if (t.value === "import") {
      if (tokens[i + 1]?.type === "punc" && tokens[i + 1].value === "(") {
        const arg = tokens[i + 2], next = tokens[i + 3];
        if (arg?.type === "str" || (arg?.type === "tpl" && next?.type === "punc" && (next.value === ")" || next.value === ","))) push(arg.value, true);
      } else if (tokens[i + 1]?.type === "str") {
        push(tokens[i + 1].value, true);
      } else {
        for (let j = i + 1; j < tokens.length; j++) {
          if (tokens[j].type === "punc" && tokens[j].value === "{" && pairs[j] > j) { j = pairs[j]; continue; }
          if (tokens[j].type === "id" && tokens[j].value === "from" && tokens[j + 1]?.type === "str") {
            push(tokens[j + 1].value, isRuntimeClause(tokens, pairs, i + 1, j));
            break;
          }
          if (tokens[j].type === "punc" && (tokens[j].value === ";" || tokens[j].value === "=")) break;
        }
      }
    } else if (t.value === "export") {
      let j = i + 1;
      const typeExport = tokens[j]?.type === "id" && tokens[j].value === "type";
      if (typeExport) j++;
      if (tokens[j]?.type === "punc" && tokens[j].value === "*") {
        j += tokens[j + 1]?.type === "id" && tokens[j + 1].value === "as" ? 3 : 1;
        if (tokens[j]?.type === "id" && tokens[j].value === "from" && tokens[j + 1]?.type === "str") push(tokens[j + 1].value, !typeExport);
      } else if (tokens[j]?.type === "punc" && tokens[j].value === "{" && pairs[j] > j) {
        const close = pairs[j];
        if (tokens[close + 1]?.type === "id" && tokens[close + 1].value === "from" && tokens[close + 2]?.type === "str") {
          push(tokens[close + 2].value, !typeExport && isRuntimeClause(tokens, pairs, j, close + 1));
        }
      }
    }
  }
  return { specs, runtimeSpecs };
}

export function analyzeTsTokens(filePath, text) {
  const tokens = tokenizeTS(text, filePath.endsWith(".tsx") || filePath.endsWith(".jsx"));
  const pairs = buildPairMap(tokens);
  const hooks = extractHooks(tokens, pairs);
  const { specs, runtimeSpecs } = extractImports(tokens, pairs);
  return { branches: countBranches(tokens, 0, tokens.length - 1), ...hooks, imports: specs, runtimeImports: runtimeSpecs };
}
