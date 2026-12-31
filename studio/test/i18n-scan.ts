// Finds English words shown to the viewer that are still written into the workbench's code instead of a catalog
// (§239): JSX text, and string literals in attributes people read (title, aria-label, placeholder, label, alt) or in
// props named like visible text. Used by the i18n test and by the migration's inventory.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

export type Finding = { file: string; line: number; kind: "text" | "attribute" | "literal"; text: string };

const READ_ATTRIBUTES = new Set(["title", "aria-label", "placeholder", "alt", "label", "subtitle", "documentTitle", "note", "help", "description", "confirm", "summary", "empty", "hint"]);

/** A run of two or more Latin letters that reads as a word, not a code, unit or name kept in every language. */
const WORD = /[A-Za-z]{2,}/;
const KEPT = /^(Tab|Enter|Shift|Esc|Ctrl|Cmd|Alt|RAQS|API|USD|CSV|JSON|PDF|URL|ID|OK|AI|LLM|IC|IR|ICIR|CAGR|MDD|Sharpe|SH\d+|SZ\d+|[A-Z]{2,5}\d*|v\d+(\.\d+)*|https?:\S+|[a-z]+[-_./][\w\-./]+|·|—|…|\W+)$/;

const shown = (text: string) => {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed || !WORD.test(trimmed)) return false;
  return !trimmed.split(/[\s,;:()/·—…]+/).filter(Boolean).every((piece) => KEPT.test(piece) || !WORD.test(piece));
};

function scanFile(path: string, root: string): Finding[] {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const findings: Finding[] = [];
  const add = (node: ts.Node, kind: Finding["kind"], text: string) => {
    if (shown(text)) findings.push({ file: relative(root, path), line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, kind, text: text.replace(/\s+/g, " ").trim() });
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) add(node, "text", node.text);
    else if (ts.isJsxAttribute(node) && node.initializer) {
      const name = node.name.getText(source);
      if (READ_ATTRIBUTES.has(name)) {
        const value = node.initializer;
        if (ts.isStringLiteral(value)) add(value, "attribute", value.text);
        else if (ts.isJsxExpression(value) && value.expression) literals(value.expression, "attribute");
      }
    } else if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent)) literals(node.expression, "literal");
    ts.forEachChild(node, visit);
  };
  /** String literals and template text an expression shows as it is (`a ? "Yes" : "No"`, `${n} items`). */
  const literals = (expression: ts.Expression, kind: Finding["kind"]) => {
    const walk = (node: ts.Node) => {
      if (compared(node)) return;
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (!ts.isElementAccessExpression(node.parent) && !ts.isCallExpression(node.parent)) add(node, kind, node.text);
        return;
      }
      if (ts.isTemplateExpression(node)) {
        add(node, kind, [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" "));
        node.templateSpans.forEach((span) => walk(span.expression));
        return;
      }
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return;
      if (ts.isCallExpression(node)) { node.arguments.forEach(walk); return; }
      ts.forEachChild(node, walk);
    };
    walk(expression);
  };
  visit(source);
  return findings;
}

/** A value compared with another (`kind === "task"`) is a code, never shown. */
function compared(node: ts.Node) {
  const parent = node.parent;
  return ts.isBinaryExpression(parent) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(parent.operatorToken.kind);
}

export function scan(root: string): Finding[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".tsx")) files.push(path);
    }
  };
  walk(root);
  return files.sort().flatMap((file) => scanFile(file, root));
}

if (import.meta.main) {
  const findings = scan(join(import.meta.dirname, "../web/src"));
  const byFile = new Map<string, number>();
  for (const finding of findings) byFile.set(finding.file, (byFile.get(finding.file) ?? 0) + 1);
  if (process.argv.includes("--list")) for (const finding of findings) console.log(`${finding.file}:${finding.line} [${finding.kind}] ${finding.text}`);
  else for (const [file, count] of [...byFile].sort((a, b) => b[1] - a[1])) console.log(`${String(count).padStart(5)} ${file}`);
  console.log(`total ${findings.length} in ${byFile.size} files`);
}
