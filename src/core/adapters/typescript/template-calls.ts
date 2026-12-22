import ts from "typescript";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { TemplateCalls } from "../../ports/type-bindings.port.ts";
import { sourceTree } from "./source-tree.ts";
import { hasSyntaxErrors } from "./syntax.ts";

type TemplateCall = TemplateCalls["calls"][number];

/**
 * A source with the calls its components' templates make written after its last line, in one function per component
 * whose `this` is the component, so the checker types each as the same call in the class; `written` gives, per function,
 * the template call each of its statements stands for. No place of the source moves and none of its types changes: the
 * functions are local to the module and add no member to the class. A callee the language does not read as one is left out.
 */
export function withTemplateCalls(source: SourceFile, templates: readonly TemplateCalls[]): { source: SourceFile; written: readonly (readonly TemplateCall[])[] } {
  const tree = sourceTree(source, ts.ScriptTarget.Latest);
  if (hasSyntaxErrors(tree)) return { source, written: [] };
  const functions = templates.flatMap(({ component, calls: made }) => {
    const calls = made.filter(({ callee }) => isCallee(callee));
    const classes = tree.statements.filter(ts.isClassDeclaration).filter(({ name }) => name?.text === component.symbol);
    const [declared] = classes;
    if (declared === undefined || classes.length > 1 || calls.length === 0) return [];
    const parameters = declared.typeParameters ?? [];
    const generic = parameters.length === 0 ? "" : `<${parameters.map((parameter) => parameter.getText(tree)).join(", ")}>`;
    const instance = parameters.length === 0 ? component.symbol : `${component.symbol}<${parameters.map(({ name }) => name.text).join(", ")}>`;
    return [{ calls, text: `function __yeAstTemplate${generic}(this: ${instance}) {\n${calls.map(({ callee }) => `${callee}();`).join("\n")}\n}` }];
  });
  if (functions.length === 0) return { source, written: [] };
  return { source: { ...source, content: [source.content, ...functions.map(({ text }) => text)].join("\n") }, written: functions.map(({ calls }) => calls) };
}

/** Whether `callee` followed by an argument list is one statement that calls it. */
function isCallee(callee: string): boolean {
  const tree = sourceTree({ path: "template-callee.ts", content: `${callee}();` }, ts.ScriptTarget.Latest);
  const [statement, ...others] = tree.statements;
  return !hasSyntaxErrors(tree) && others.length === 0 && statement !== undefined && ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression);
}

/** The statements of `tree` its source wrote itself, and each call `withTemplateCalls` wrote after them with the template call it stands for. */
export function templateCallsIn(tree: ts.SourceFile, written: readonly (readonly TemplateCall[])[]): { own: readonly ts.Statement[]; calls: readonly { node: ts.CallExpression; at: TemplateCall }[] } {
  const own = tree.statements.length - written.length;
  return {
    own: tree.statements.slice(0, own),
    calls: written.flatMap((calls, index) => {
      const body = (tree.statements[own + index] as ts.FunctionDeclaration).body!.statements;
      return calls.map((at, statement) => ({ node: (body[statement] as ts.ExpressionStatement).expression as ts.CallExpression, at }));
    }),
  };
}
