import ts from "typescript";
import type { Evidence } from "../../domain/shared/fact.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { WrittenNames } from "../../ports/written-names.port.ts";
import { sourceTree } from "./source-tree.ts";

const SCRIPT = /\.[cm]?[jt]sx?$/;
const MARKUP_COMMENT = /<!--[\s\S]*?-->/g;

/** The names a script writes are those of its tokens, so its comments write none; any other text is markup, read as written. */
export function createWrittenNames(): WrittenNames {
  return {
    placesOf(files, name) {
      const word = new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`, "g");
      return files.filter(({ content }) => content.includes(name)).flatMap((file) => (SCRIPT.test(file.path) ? inTokens(file, word) : inText(file, word)));
    },
  };
}

function inTokens(file: SourceFile, word: RegExp): Evidence[] {
  const tree = sourceTree(file, ts.ScriptTarget.Latest, ts.ScriptKind.Unknown);
  const found: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJSDoc(node)) return;
    const children = node.getChildren(tree);
    if (children.length > 0) return children.forEach(visit);
    const start = node.getStart(tree);
    for (const { index } of tree.text.slice(start, node.end).matchAll(word)) found.push(start + index);
  };
  visit(tree);
  return found.map((at) => ({ path: file.path, line: tree.getLineAndCharacterOfPosition(at).line + 1 }));
}

function inText({ path, content }: SourceFile, word: RegExp): Evidence[] {
  const text = content.replace(MARKUP_COMMENT, (comment) => comment.replace(/[^\n]/g, " "));
  return [...text.matchAll(word)].map(({ index }) => ({ path, line: text.slice(0, index).split("\n").length }));
}
