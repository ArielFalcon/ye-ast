import type { Finding } from "../../domain/shared/fact.ts";
import { ENTRY_INVOCATIONS, type FrameworkInvocations } from "../../ports/framework-invocations.port.ts";
import { spanOf, unknown } from "./findings.ts";
import { supertypeClausesOf } from "./java-dispatch-targets.ts";
import { externalNames, scopeOf, type JavaFile, type JavaProject, type TypeDecl } from "./java-symbols.ts";
import { annotationUses, ENTRYPOINT_ANNOTATIONS, isScannedBean, type SpringAnnotations } from "./request-mapping.ts";

function ancestorsOf(type: TypeDecl, project: JavaProject): TypeDecl[] {
  const visited = new Set<TypeDecl>([type]);
  const pending = [type];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    for (const clause of supertypeClausesOf(current.node, current.file, project)) {
      if (clause.type === undefined || visited.has(clause.type)) continue;
      visited.add(clause.type);
      pending.push(clause.type);
    }
  }
  visited.delete(type);
  return [...visited];
}

export function unexplainedOfFile(file: JavaFile, project: JavaProject, invocations: FrameworkInvocations, annotations: SpringAnnotations): Finding<never>[] {
  const findings: Finding<never>[] = [];
  const owned = (name: string) => invocations.owns.some((prefix) => name.startsWith(prefix));
  const explained = new Set(invocations.rows.flatMap((row) => row.by === "supertype" ? [row.type] : []));
  const entries = new Set([...ENTRYPOINT_ANNOTATIONS, ...invocations.rows.flatMap((row) => row.by === "annotation" && ENTRY_INVOCATIONS.includes(row.invocation) ? [row.type] : [])]);
  for (const type of project.typesOf(file).filter((type) => type.kind === "class")) {
    try {
      const ancestors = ancestorsOf(type, project);
      const overriding = type.methods.filter((method) => method.overrides && !ancestors.some((ancestor) => ancestor.methods.some((candidate) => candidate.name === method.name && candidate.parameterTypes.length === method.parameterTypes.length)));
      if (isScannedBean(type, annotations) || overriding.length > 0) {
        const reported = new Set<string>();
        for (const clause of supertypeClausesOf(type.node, file, project)) {
          const fqn = clause.resolved?.kind === "platform" || clause.resolved?.kind === "library" ? clause.resolved.fqn : undefined;
          if (fqn === undefined || !owned(fqn) || explained.has(fqn) || reported.has(fqn)) continue;
          reported.add(fqn);
          findings.push(unknown("no-extractor", [type.node, ...overriding.map((method) => method.node)].map((node) => ({ ...spanOf(file.path, node), via: fqn })), { symbol: type.qualifiedName, raisedBy: fqn }));
        }
      }
      for (const method of type.methods.filter((method) => method.hasBody)) {
        const uses = annotationUses(method.node, scopeOf(type));
        if (uses.some((use) => entries.has(annotations.keyOf(use) ?? ""))) continue;
        for (const use of uses) {
          if (annotations.keyOf(use) !== undefined || typeof project.lookupType(use.name, use.scope) === "object") continue;
          const candidates = externalNames(use.name, use.scope.file, false).filter(owned);
          if (candidates.length === 0) continue;
          const raisedBy = candidates.length === 1 ? candidates[0]! : use.name;
          findings.push(unknown("no-extractor", [{ ...spanOf(file.path, method.node), via: raisedBy }], { symbol: `${type.qualifiedName}.${method.name}`, raisedBy }));
        }
      }
    } catch {
      findings.push(unknown("unresolved", [spanOf(file.path, type.node)]));
    }
  }
  return findings;
}
