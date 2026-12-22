import type { Node } from "web-tree-sitter";
import type { DataEffect } from "../../domain/trace/trace-fact.ts";
import type { UnplacedCause } from "../../domain/trace/data-effect-site.ts";
import { isJvmTestFile } from "../../domain/languages/java.ts";
import { resolve } from "./java-declared-types.ts";
import { SCANNED_STEREOTYPES } from "./request-mapping.ts";
import { annotationsOf, type JavaProject, type MethodDecl, type TypeDecl } from "./java-symbols.ts";

type Access = DataEffect["access"];
export interface Statement {
  access: Access;
  table?: string;
  /** Its text and its result maps name no type handler, other statement, call or part the document does not hold: it only reads its parameters and fills its results. */
  plain: boolean;
  /** One of its result maps picks a constructor by its arguments. */
  constructs: boolean;
}

/** The statements of the XML mappers of a snapshot, by namespace and statement id. */
export type MapperStatements = ReadonlyMap<string, readonly Statement[]>;

const MAPPER = "org.apache.ibatis.annotations.Mapper";
const MAPPER_SCAN = "org.mybatis.spring.annotation.MapperScan";
/** The simple names of the annotation that scans for mappers and of the one that holds several. */
const MAPPER_SCANS: ReadonlySet<string> = new Set(["MapperScan", "MapperScans"]);
const SQL_ANNOTATIONS: ReadonlyMap<string, Access> = new Map([
  ["org.apache.ibatis.annotations.Select", "read"], ["org.apache.ibatis.annotations.Insert", "write"],
  ["org.apache.ibatis.annotations.Update", "write"], ["org.apache.ibatis.annotations.Delete", "write"],
]);
const XML_STATEMENTS: ReadonlyMap<string, Access> = new Map([["select", "read"], ["insert", "write"], ["update", "write"], ["delete", "write"]]);
const MAX_INCLUDE_DEPTH = 8;

/** The result of a mapper call: the effect, or the cause the call cannot be placed as one. */
export type MapperOutcome = DataEffect | { unplaced: UnplacedCause };

/** Code and XML that implement interfaces by a scan or a factory whose selection no annotation of the sources states. */
const CONFIGURED_SCAN = /\b(?:MapperScannerConfigurer|ClassPathMapperScanner|MapperFactoryBean|ClassPathScanningCandidateComponentProvider|ClassPathBeanDefinitionScanner)\b|mybatis\.org\/schema\/mybatis-spring/;
/** Spring XML configuration a web application keeps beside its pages, which no reader brings into the sources. */
const UNREAD_CONFIGURATION = /(^|\/)src\/main\/webapp\/.+\.xml$/;
/** A package a scan names in full: no placeholder, no pattern, no list in one text. */
const SETTLED_PACKAGE = /^[\w.]+$/;

/** What a snapshot says of MyBatis beside the declarations of its types. */
export interface MapperContext {
  /** Whether a scan `MapperDeclarations` does not read may implement interfaces. */
  scansInterfaces: boolean;
  /** The statements of the XML mappers; absent where the sources configure MyBatis in code, which may run around any statement. */
  statements?: MapperStatements;
}

/** A name of MyBatis, or of a library that extends it with interfaces of its own, in a Java source. */
const MYBATIS_NAME = /\b(?:org\.apache\.ibatis|org\.mybatis|com\.baomidou\.mybatisplus|com\.github\.pagehelper|tk\.mybatis)\.[\w.]+/g;
/** The names of it that declare mappers and type handlers, and configure nothing else. */
const DECLARING_NAME = /^org\.apache\.ibatis\.(?:annotations\.|type\.[A-Z])|^org\.mybatis\.spring\.annotation\.MapperScan$/;

export function mapperContextOf(sources: readonly { path: string; content: string }[], paths: readonly string[]): MapperContext {
  const configured = sources.some(({ path, content }) => path.endsWith(".java") && !isJvmTestFile(path) && [...content.matchAll(MYBATIS_NAME)].some(([name]) => !DECLARING_NAME.test(name)));
  return { scansInterfaces: configuresInterfaceScan(sources, paths), ...(configured ? {} : { statements: mapperStatements(sources) }) };
}

/** Whether the sources may register implementations of interfaces by a scan `MapperDeclarations` does not read. */
export function configuresInterfaceScan(sources: readonly { content: string }[], paths: readonly string[]): boolean {
  return paths.some((path) => UNREAD_CONFIGURATION.test(path)) || sources.some(({ content }) => CONFIGURED_SCAN.test(content));
}

/** The interfaces a snapshot declares as MyBatis mappers: those annotated `@Mapper`, and those below a `@MapperScan` package. */
export interface MapperDeclarations {
  isMapper(type: TypeDecl): boolean;
  /** Whether a mapper scan may implement the interface: none does whose packages all leave it out or whose marker it does not carry. */
  mayScan(type: TypeDecl): boolean;
}

export function mapperDeclarations(project: JavaProject): MapperDeclarations {
  const scans = project.types.flatMap((type) => annotationsOf(type.node).filter((annotation) => MAPPER_SCANS.has(annotation.childForFieldName("name")?.text.split(".").at(-1) ?? "")).map((annotation) => ({ annotation, type })));
  const packages = scans.flatMap(({ annotation, type }) => annotationTypeOf(annotation, type, project) === MAPPER_SCAN ? scanPackages(annotation) : []);
  const isIn = (type: TypeDecl, scanned: string) => packageOf(type) === scanned || packageOf(type).startsWith(`${scanned}.`);
  return {
    isMapper: (type) => type.kind === "interface" && (annotationsOf(type.node).some((annotation) => annotationTypeOf(annotation, type, project) === MAPPER) || (type.outer === undefined && packages.some((scanned) => isIn(type, scanned)))),
    mayScan: (type) => scans.some(({ annotation, type: configuration }) => {
      if (annotationTypeOf(annotation, configuration, project) !== MAPPER_SCAN) return true;
      const pairs = argumentPairs(annotation);
      const marker = pairs.find(({ key }) => key === "annotationClass")?.value;
      const marked = marker?.type === "class_literal" && marker.namedChildren[0] !== undefined ? libraryTypeOf(marker.namedChildren[0]!, configuration, project) : undefined;
      if (marked !== undefined && !annotationsOf(type.node).some((own) => annotationTypeOf(own, type, project) === marked)) return false;
      const named = pairs.filter(({ key }) => key === "value" || key === "basePackages").flatMap(({ value }) => literalsOf(value) ?? [""]);
      return named.length === 0 || pairs.some(({ key }) => key === "basePackageClasses") || named.some((scanned) => !SETTLED_PACKAGE.test(scanned) || isIn(type, scanned));
    }),
  };
}

function packageOf(type: TypeDecl): string {
  return type.fqn.slice(0, Math.max(0, type.fqn.length - type.qualifiedName.length - 1));
}

/** The statements that may run for `operation` on a mapper, by annotation or by XML; none for a method with a body, which is code. */
export function statementsOf(type: TypeDecl, operation: string, project: JavaProject, statements: MapperStatements): readonly Statement[] | undefined {
  const methods = project.hierarchy(type).types.flatMap((owner) => owner.methods.filter((method) => method.name === operation));
  if (methods.some((method) => method.hasBody)) return undefined;
  return [...methods.flatMap((method) => annotatedStatements(method, project)), ...(statements.get(`${type.fqn}#${operation}`) ?? [])];
}

/** Whether an annotation of a mapper or of its method states no more than the mapper and its statement, or a bean of it. */
export function declaresStatement(annotation: Node, type: TypeDecl, project: JavaProject): boolean {
  const name = annotationTypeOf(annotation, type, project);
  return name !== undefined && (name === MAPPER || SQL_ANNOTATIONS.has(name) || SCANNED_STEREOTYPES.has(name));
}

/** The effect of `operation` on a mapper: its statement decides the access, and the table when one table is proven. */
export function mapperEffect(line: number, operation: string, type: TypeDecl, project: JavaProject, statements: MapperStatements): MapperOutcome | undefined {
  const found = statementsOf(type, operation, project, statements);
  if (found === undefined) return undefined;
  if (found.length === 0) return { unplaced: "mapper-statement-absent" };
  const [statement] = found;
  if (found.length !== 1 || statement === undefined) return { unplaced: "mapper-statement-ambiguous" };
  return { kind: "data", line, operation, access: statement.access, ...(statement.table === undefined ? {} : { target: { kind: "table", name: statement.table } }) };
}

function annotatedStatements(method: MethodDecl, project: JavaProject): Statement[] {
  return annotationsOf(method.node).flatMap((annotation) => {
    const access = SQL_ANNOTATIONS.get(annotationTypeOf(annotation, method.owner, project) ?? "");
    if (access === undefined) return [];
    const sql = stringValues(annotation, "value");
    const table = sql === undefined ? undefined : sqlTable(sql.join(" "));
    return [{ access, ...(table === undefined ? {} : { table }), plain: sql !== undefined && statesOnlyValues(sql.join(" ")), constructs: false }];
  });
}

/** The statements of every `<mapper namespace>` document among the sources. */
export function mapperStatements(sources: readonly { path: string; content: string }[]): MapperStatements {
  const statements = new Map<string, Statement[]>();
  const documents = sources.flatMap(({ path, content }) => {
    if (!path.endsWith(".xml") || !content.includes("<mapper")) return [];
    const text = content.replace(/<!--[\s\S]*?-->/g, "");
    const namespace = /<mapper\b[^>]*\bnamespace\s*=\s*"([^"]+)"/.exec(text)?.[1];
    return namespace === undefined ? [] : [{ namespace, text }];
  });
  const resultMaps = new Map<string, string>();
  for (const { namespace, text } of documents) for (const [whole, attributes] of text.matchAll(/<resultMap\b([^>]*?)(?:\/>|>[\s\S]*?<\/resultMap>)/g)) {
    const key = `${namespace}.${/\bid\s*=\s*"([^"]+)"/.exec(attributes!)?.[1]}`;
    resultMaps.set(key, `${resultMaps.get(key) ?? ""}${whole}`);
  }
  for (const { namespace, text } of documents) {
    const fragments = new Map([...text.matchAll(/<sql\b[^>]*\bid\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/sql>/g)].map((match) => [match[1]!, match[2]!] as const));
    for (const match of text.matchAll(/<(select|insert|update|delete)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
      const id = /\bid\s*=\s*"([^"]+)"/.exec(match[2]!)?.[1];
      if (id === undefined) continue;
      const body = expandIncludes(match[3]!, fragments, 0);
      const table = sqlTable(plainSql(body));
      const maps = resultMapsNamed(match[2]!, namespace, resultMaps);
      const key = `${namespace}#${id}`;
      statements.set(key, [...statements.get(key) ?? [], { access: XML_STATEMENTS.get(match[1]!)!, ...(table === undefined ? {} : { table }), plain: maps !== undefined && statesOnlyValues(`${match[2]!} ${body} ${maps}`), constructs: maps?.includes("<constructor") === true }]);
    }
  }
  return statements;
}

/** The text of the result maps the attributes of a text name, with those each one extends or nests; none when a document declares one of them nowhere. */
function resultMapsNamed(text: string, namespace: string, resultMaps: ReadonlyMap<string, string>, seen: Set<string> = new Set()): string | undefined {
  let found = "";
  for (const [, , names] of text.matchAll(/\b(?:resultMap|extends)\s*=\s*(["'])(.*?)\1/g)) for (const name of names!.split(",").map((each) => each.trim())) {
    const key = name.includes(".") ? name : `${namespace}.${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const map = resultMaps.get(key);
    const nested = map === undefined ? undefined : resultMapsNamed(map, key.slice(0, key.lastIndexOf(".")), resultMaps, seen);
    if (nested === undefined) return undefined;
    found += `${map}${nested}`;
  }
  return found;
}

/** What makes MyBatis run more than a statement states: a type handler or a language it names, a nested statement, a legacy parameter map, a fragment no document holds. */
const RUNS_MORE = /typeHandler|\b(?:lang|parameterMap|select)\s*=|\$\{unresolved\}/;
/** The parts of a statement MyBatis evaluates: placeholders and the attributes of its dynamic tags. */
const EXPRESSIONS = /[#$]\{[^}]*\}|\b(?:collection|test|value)\s*=\s*(?:"[^"]*"|'[^']*')/g;

/** Whether the text of a statement and its result maps states only values: it names nothing that runs more, and no expression of it calls. */
function statesOnlyValues(text: string): boolean {
  return !RUNS_MORE.test(text) && (text.match(EXPRESSIONS) ?? []).every((expression) => !/[(@]/.test(expression));
}

/** An `<include refid>` becomes its fragment's body; one that names no fragment of the document stays, which hides the table. */
function expandIncludes(body: string, fragments: ReadonlyMap<string, string>, depth: number): string {
  return body.replace(/<include\b[^>]*\brefid\s*=\s*"([^"]+)"[^>]*\/>|<include\b[^>]*\brefid\s*=\s*"([^"]+)"[^>]*>[\s\S]*?<\/include>/g, (whole, direct: string | undefined, nested: string | undefined) => {
    const fragment = fragments.get(direct ?? nested ?? "");
    return fragment === undefined || depth >= MAX_INCLUDE_DEPTH ? "${unresolved}" : expandIncludes(fragment, fragments, depth + 1);
  });
}

/** The SQL text of a statement body: dynamic tags dropped, CDATA unwrapped. */
function plainSql(body: string): string {
  const literal: string[] = [];
  const hidden = body.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, text: string) => `\u0000${literal.push(text) - 1}\u0000`);
  return hidden.replace(/<\/?[A-Za-z][^>]*>/g, " ").replace(/\u0000(\d+)\u0000/g, (_, index: string) => literal[Number(index)]!);
}

const TABLE_REFERENCE = /(?<!\b(?:for|key)\s+)\b(?:from|join|into|update)\s+([`"[]?[A-Za-z_][\w.]*[`"\]]?)/gi;
const TABLE_LIST = /\bfrom\s+[\w.`"]+(?:\s+(?:as\s+)?\w+)?\s*,/i;

/** The one table a SQL text names, or none when it names several, lists them, or builds a name at run time. */
function sqlTable(sql: string): string | undefined {
  if (sql.includes("${") || TABLE_LIST.test(sql)) return undefined;
  const tables = new Map<string, string>();
  for (const match of sql.matchAll(TABLE_REFERENCE)) {
    const name = match[1]!.replace(/[`"[\]]/g, "");
    tables.set(name.toLowerCase(), name);
  }
  return tables.size === 1 ? [...tables.values()][0] : undefined;
}

/** The qualified name of the type outside the repository an annotation on `type`, or on a member of it, names; none for one the repository declares. */
export function annotationTypeOf(annotation: Node, type: TypeDecl, project: JavaProject): string | undefined {
  const name = annotation.childForFieldName("name");
  return name === null ? undefined : libraryTypeOf(name, type, project);
}

function libraryTypeOf(name: Node, type: TypeDecl, project: JavaProject): string | undefined {
  const found = resolve(name, type.file, project, type.outer, name, true);
  return found?.kind === "platform" || found?.kind === "library" ? found.fqn : undefined;
}

/** The packages a `@MapperScan` names; none when it filters the scan by annotation or marker, which a package alone does not decide. */
function scanPackages(annotation: Node): string[] {
  const pairs = argumentPairs(annotation);
  if (pairs.some(({ key }) => key === "annotationClass" || key === "markerInterface")) return [];
  return pairs.filter(({ key }) => key === "value" || key === "basePackages").flatMap(({ value }) => literalsOf(value) ?? []);
}

function stringValues(annotation: Node, name: string): string[] | undefined {
  const pair = argumentPairs(annotation).find(({ key }) => key === name);
  return pair === undefined ? undefined : literalsOf(pair.value);
}

function argumentPairs(annotation: Node): { key: string; value: Node }[] {
  const list = annotation.childForFieldName("arguments");
  return (list?.namedChildren ?? []).flatMap((node) => {
    if (node.type !== "element_value_pair") return [{ key: "value", value: node }];
    const key = node.childForFieldName("key")?.text;
    const value = node.childForFieldName("value");
    return key === undefined || value === null ? [] : [{ key, value }];
  });
}

/** The string literals of a value, a single one or an array of them; none when any element is not a plain literal. */
function literalsOf(value: Node): string[] | undefined {
  const elements = value.type === "element_value_array_initializer" ? value.namedChildren : [value];
  const texts = elements.map((element) => element.type === "string_literal" ? element.text.replace(/^"""\s*|\s*"""$/g, "").replace(/^"|"$/g, "") : undefined);
  return texts.every((text) => text !== undefined) ? texts as string[] : undefined;
}
