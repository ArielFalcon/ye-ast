import ts from "typescript";
import type { DeclarationEvidenceReader } from "../../ports/declaration-evidence.port.ts";

/** Syntactic evidence only. An ambiguous scope or malformed file proves nothing. */
export function createDeclarationEvidenceReader(): DeclarationEvidenceReader {
  return { validate({ path, base, head, names, deleted }) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || base === undefined || (!deleted && head === undefined)) return names;
    const before = declarations(path, base);
    const after = deleted ? new Map<string, DeclarationCount>() : head === base ? before : declarations(path, head!);
    if (before === undefined || after === undefined) return names;
    const retained = new Set<string>();
    for (const [key, { count }] of before) {
      if (key.includes("<anonymous>") || (after.get(key)?.count ?? 0) < count) retained.add(key.slice(0, key.indexOf("\0")));
    }
    return names.filter((name) => retained.has(name));
  }, owners({ path, base, head, names, deleted }) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || base === undefined || (!deleted && head === undefined)) return new Map();
    const before = declarations(path, base);
    const after = deleted ? new Map<string, DeclarationCount>() : head === base ? before : declarations(path, head!);
    if (before === undefined || after === undefined) return new Map();
    const result = new Map<string, string[]>();
    const unknown = new Set<string>();
    for (const [key, { count, owner }] of before) {
      if ((after.get(key)?.count ?? 0) >= count && !key.includes("<anonymous>")) continue;
      const name = key.slice(0, key.indexOf("\0"));
      if (!names.includes(name)) continue;
      const match = owner?.match(new RegExp(`^(?:${ts.SyntaxKind.ClassDeclaration}|${ts.SyntaxKind.InterfaceDeclaration}):(.+)$`));
      if (match === undefined || match === null || key.includes("<anonymous>")) unknown.add(name);
      else {
        const held = result.get(name) ?? [];
        for (let i = 0; i < count - (after.get(key)?.count ?? 0); i++) held.push(match[1]!);
        result.set(name, held);
      }
    }
    for (const name of unknown) result.delete(name);
    return result;
  } };
}

/** A variable, binding or parameter a body declares for itself; a parameter property is a member of its class. */
function isLocal(node: ts.Node): boolean {
  return ts.isVariableDeclaration(node) || ts.isBindingElement(node) || (ts.isParameter(node) && !ts.isParameterPropertyDeclaration(node, node.parent));
}

interface DeclarationCount { count: number; owner: string | undefined }

function declarations(path: string, text: string): Map<string, DeclarationCount> | undefined {
  let tree: ts.SourceFile | undefined;
  const result = ts.transpileModule(text, { fileName: path, reportDiagnostics: true, compilerOptions: { noResolve: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.Preserve }, transformers: { before: [() => (source) => { tree = source; return source; }] } });
  if (tree === undefined || result.diagnostics?.some((d) => d.category === ts.DiagnosticCategory.Error)) return undefined;
  const counts = new Map<string, DeclarationCount>();
  let ambiguous = false;
  const ownerKeys = new Set<string>();
  const visit = (node: ts.Node, owners: readonly string[], inBody = false): void => {
    const directOwner = node.parent !== undefined && (ts.isClassDeclaration(node.parent) || ts.isInterfaceDeclaration(node.parent)) ? owners.at(-1) : undefined;
    const named = !(inBody && isLocal(node)) && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isMethodDeclaration(node) || ts.isMethodSignature(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) || ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node) || ts.isTypeParameterDeclaration(node) || ts.isImportEqualsDeclaration(node));
    let owner = owners;
    if (ts.isConstructorDeclaration(node)) {
      const key = `constructor\0${JSON.stringify(owners)}\0${node.kind}`;
      counts.set(key, { count: (counts.get(key)?.count ?? 0) + 1, owner: directOwner });
      if (ownerKeys.has(key)) ambiguous = true;
      ownerKeys.add(key);
      owner = [...owners, `${node.kind}:constructor`];
    }
    if (named) {
      const name = node.name;
      if (name !== undefined && ts.isIdentifier(name)) {
        const key = `${name.text}\0${JSON.stringify(owners)}\0${node.kind}`;
        counts.set(key, { count: (counts.get(key)?.count ?? 0) + 1, owner: directOwner });
        if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isInterfaceDeclaration(node) || ts.isModuleDeclaration(node)) {
          if (ownerKeys.has(key)) ambiguous = true;
          ownerKeys.add(key);
          owner = [...owners, `${node.kind}:${name.text}`];
        }
      } else if (name !== undefined && !ts.isObjectBindingPattern(name) && !ts.isArrayBindingPattern(name)) ambiguous = true;
    }
    if (ts.isBlock(node) || ts.isObjectLiteralExpression(node) || ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) || ts.isCatchClause(node) || ts.isCaseBlock(node) || ts.isArrowFunction(node) || (ts.isFunctionExpression(node) && node.name === undefined) || (ts.isClassExpression(node) && node.name === undefined)) owner = [...owners, "<anonymous>"];
    node.forEachChild((child) => visit(child, owner, inBody || ts.isFunctionLike(node)));
  };
  visit(tree, []);
  return ambiguous ? undefined : counts;
}
