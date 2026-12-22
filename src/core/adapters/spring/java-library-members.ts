import type { LibraryMember, LibrarySignatures } from "../../ports/library-signatures.port.ts";
import { classHead } from "./java-library-type-text.ts";

function objectMember(member: LibraryMember): boolean {
  return (member.name === "equals" && member.parameters.length === 1 && member.parameters[0] === "java.lang.Object") ||
    ((member.name === "hashCode" || member.name === "toString") && member.parameters.length === 0);
}

/**
 * The interface's uniquely proven abstract member, or an explicit absence or uncertainty. An abstract method no
 * declaration with a body of its name and arity stands beside is a member no `default` implements, so two of different
 * names leave the interface no function type (JLS 9.8).
 */
export function functionalMember(fqn: string, signatures: LibrarySignatures): LibraryMember | "not-functional" | "signatures-absent" | undefined {
  const declarations: { owner: string; key: string; member: LibraryMember }[] = [];
  const seen = new Set<string>();
  for (const pending = [fqn]; pending.length > 0; ) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    const type = signatures.typeOf(current);
    if (type === undefined) return "signatures-absent";
    for (const member of type.members) if (!member.static) declarations.push({ owner: current, key: `${member.name}/${member.parameters.length}`, member });
    for (const supertype of type.supertypes) pending.push(classHead(supertype) ?? supertype);
  }
  if (declarations.some(({ member }) => member.abstract && member.name === "equals" && member.parameters.length === 1 && !member.parameters[0]!.includes("."))) return undefined;
  const abstract = new Set(declarations.filter(({ member }) => member.abstract && !objectMember(member)).map(({ key }) => key));
  const implemented = new Set(declarations.filter(({ member }) => !member.abstract).map(({ key }) => key));
  const unimplemented = [...abstract].filter((key) => !implemented.has(key));
  if (abstract.size === 0 || (abstract.size > 1 && unimplemented.length === abstract.size) || new Set(unimplemented.map((key) => key.split("/")[0])).size > 1) return "not-functional";
  const [key] = abstract;
  if (abstract.size !== 1 || key === undefined) return undefined;
  const named = declarations.filter((declaration) => declaration.key === key);
  const own = named.filter(({ owner }) => owner === fqn);
  if (own.length !== 1) return undefined;
  const member = own[0]!.member;
  return named.every(({ member: candidate }) => candidate.abstract && candidate.parameters.every((parameter, index) => parameter === member.parameters[index])) ? member : undefined;
}

