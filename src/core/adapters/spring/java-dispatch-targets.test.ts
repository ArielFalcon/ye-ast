import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createJavaParser, createJavaTreeHolds } from "../tree-sitter/java-parser.adapter.ts";
import { createJavaNameBindings } from "./java-name-bindings.adapter.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { DispatchTargets } from "../../ports/import-origins.port.ts";
import { FUNCTION_VALUE_AWAITS_JDK } from "../../domain/shared/fact.ts";
import { closureOf, hierarchyOf } from "./java-dispatch-targets.ts";
import { withoutCause } from "./java-dispatch.testing.ts";
import { withJavaSources } from "./java-project.ts";
import { createJavaProject } from "./java-symbols.ts";

function java(path: string, lines: readonly string[]): SourceFile {
  return { path: `src/main/java/app/${path}`, content: `${lines.join("\n")}\n` };
}

/** `send` is declared at line 4, so a site on line 3 (its annotation) or 4 names it. */
const PORT = java("Port.java", ["package app;", "", "public interface Port {", "  void send(String message);", "  void close();", "}"]);
const SENDER = java("Sender.java", ["package app;", "", "public class Sender implements Port {", "  public void send(String message) {}", "  public void close() {}", "}"]);

async function answerOf(sources: readonly SourceFile[], port: SourceFile = PORT, line = 4): Promise<DispatchTargets> {
  const [targets] = await createJavaNameBindings(createJavaParser, [port, ...sources]).dispatchTargets([{ file: port.path, line, name: "send" }]);
  return targets!;
}

async function targetsOf(sources: readonly SourceFile[], port: SourceFile = PORT, line = 4): Promise<DispatchTargets> {
  return withoutCause(await answerOf(sources, port, line));
}

/** The places a refused answer names as its cause, `path:line` and the construct standing there. */
async function causeOf(sources: readonly SourceFile[], port: SourceFile = PORT, line = 4): Promise<readonly string[] | undefined> {
  const answer = await answerOf(sources, port, line);
  return answer.kind === "unknown" ? answer.cause : undefined;
}

const body = (source: SourceFile, line: number) => ({ file: source.path, start: line, nameLine: line });

test("a body-less method runs, for each concrete class below its owner, that class's own declaration or the nearest one up its class chain", async () => {
  const loud = java("Loud.java", ["package app;", "", "public class Loud extends Sender {", "  @Override", "  public void send(String message) {}", "}"]);
  const quiet = java("Quiet.java", ["package app;", "", "public class Quiet extends Sender {}"]);
  const base = java("Base.java", ["package app;", "", "public abstract class Base implements Port {}"]);
  const leaf = java("Leaf.java", ["package app;", "", "public class Leaf extends Base {", "  public void send(String message) {}", "  public void close() {}", "}"]);

  assert.deepEqual(await targetsOf([SENDER, loud, quiet, base, leaf]), {
    kind: "bodies",
    bodies: [body(leaf, 4), { file: loud.path, start: 4, nameLine: 5 }, body(SENDER, 4)],
  });
});

test("an annotation other than the language's own on the owner or the method may make a generator or a proxy implement it, so the bodies are unknown", async () => {
  const mapped = { ...PORT, content: PORT.content.replace("public interface Port {", "@Mapper\npublic interface Port {") };
  const routed = { ...PORT, content: PORT.content.replace("  void send(String message);", "  @Deprecated @Get(\"/x\") void send(String message);") };
  const deprecated = { ...PORT, content: PORT.content.replace("  void send(String message);", "  @Deprecated void send(String message);") };

  assert.deepEqual(await targetsOf([SENDER], mapped, 5), { kind: "unknown", reason: "generated implementation" });
  assert.deepEqual(await targetsOf([SENDER], routed), { kind: "unknown", reason: "generated implementation" });
  assert.deepEqual(await targetsOf([SENDER], deprecated), { kind: "bodies", bodies: [body(SENDER, 4)] });
});

test("an owner whose hierarchy reaches a type outside the repository has unknown bodies", async () => {
  const framework = { ...PORT, content: PORT.content.replace("public interface Port {", "public interface Port extends org.springframework.data.repository.Repository<String, Long> {") };

  assert.deepEqual(await targetsOf([SENDER], framework), { kind: "unknown", reason: "generated implementation" });
});

test("an anonymous or a local class that implements the owner or a type below it makes the bodies unknown", async () => {
  const anonymous = java("Anonymous.java", ["package app;", "", "class Anonymous {", "  Port port = new Sender() {", "    public void send(String message) {}", "  };", "}"]);
  const local = java("Local.java", ["package app;", "", "class Local {", "  void run() {", "    class Inline implements Port { public void send(String m) {} public void close() {} }", "  }", "}"]);

  assert.deepEqual(await targetsOf([SENDER, anonymous]), { kind: "unknown", reason: "dispatch not proven" });
  assert.deepEqual(await targetsOf([SENDER, local]), { kind: "unknown", reason: "dispatch not proven" });
});

test("a lambda or a method reference makes the bodies of a functional interface unknown, not those of an interface with two abstract methods", async () => {
  const functional = java("Port.java", ["package app;", "", "public interface Port {", "  void send(String message);", "  boolean equals(Object other);", "}"]);
  const single = java("Sender.java", ["package app;", "", "public class Sender implements Port {", "  public void send(String message) {}", "}"]);
  const lambda = java("Tasks.java", ["package app;", "", "class Tasks {", "  Object task = java.util.stream.Stream.of(1).map(x -> x);", "}"]);

  assert.deepEqual(await targetsOf([single, lambda], functional), { kind: "unknown", reason: "dispatch not proven" });
  assert.deepEqual(await targetsOf([single], functional), { kind: "bodies", bodies: [body(single, 4)] });
  assert.deepEqual(await targetsOf([SENDER, lambda]), { kind: "bodies", bodies: [body(SENDER, 4)] });
});

test("an enum below the owner makes the bodies unknown, since its constants may declare their own", async () => {
  const kinds = java("Kinds.java", ["package app;", "", "enum Kinds implements Port {", "  ONE;", "  public void send(String message) {}", "  public void close() {}", "}"]);

  assert.deepEqual(await targetsOf([SENDER, kinds]), { kind: "unknown", reason: "dispatch not proven" });
});

test("a concrete class whose chain reaches no single body of the method's signature makes the bodies unknown", async () => {
  const inherited = java("Listed.java", ["package app;", "", "import java.util.ArrayList;", "", "public class Listed extends ArrayList<String> implements Port {", "  public void close() {}", "}"]);
  const overload = java("Sender.java", ["package app;", "", "public class Sender implements Port {", "  public void send(Integer message) {}", "  public void close() {}", "}"]);

  assert.deepEqual(await targetsOf([SENDER, inherited]), { kind: "unknown", reason: "dispatch not proven" });
  assert.deepEqual(await targetsOf([overload]), { kind: "unknown", reason: "dispatch not proven" });
});

test("a supertype the strict reading leaves unsettled under the name of the owner or a type below it makes the bodies unknown", async () => {
  const elsewhere = java("other/Stranger.java", ["package app.other;", "", "public class Stranger implements Port {", "  public void send(String message) {}", "  public void close() {}", "}"]);
  const unrelated = java("other/Unrelated.java", ["package app.other;", "", "public class Unrelated implements Missing {}"]);

  assert.deepEqual(await targetsOf([SENDER, elsewhere]), { kind: "unknown", reason: "dispatch not proven" });
  assert.deepEqual(await targetsOf([SENDER, unrelated]), { kind: "bodies", bodies: [body(SENDER, 4)] });
});

test("a JDK API that implements an interface at run time, named anywhere, makes every body unknown", async () => {
  const proxy = java("Proxies.java", ["package app;", "", "import java.lang.reflect.Proxy;", "", "class Proxies {", "  Object make() { return Proxy.newProxyInstance(null, null, null); }", "}"]);

  assert.deepEqual(await targetsOf([SENDER, proxy]), { kind: "unknown", reason: "generated implementation" });
});

test("a default in a more specific interface overrides the abstract method it inherits, so an interface left with one abstract method is functional and a lambda makes its bodies unknown", async () => {
  const base = java("Base.java", ["package app; public interface Base { void close(); }"]);
  const port = java("Port.java", ["package app;", "public interface Port extends Base {", " void send(String s);", " default void close() {}", "}"]);
  const lambda = java("Refs.java", ["package app; class Refs { Port p = s -> System.exit(1); }"]);
  const sender = java("Sender.java", ["package app;", "public class Sender implements Port {", " public void send(String s) {}", " public void close() {}", "}"]);

  assert.deepEqual(await targetsOf([base, lambda, sender], port, 3), { kind: "unknown", reason: "dispatch not proven" });
});

test("a lambda that implements a functional interface below the owner makes the owner's bodies unknown", async () => {
  const sub = java("Sub.java", ["package app; public interface Sub extends Port { default void close() {} }"]);
  const lambda = java("Refs.java", ["package app; class Refs { Sub p = s -> System.exit(1); }"]);

  assert.deepEqual(await targetsOf([SENDER, sub, lambda]), { kind: "unknown", reason: "dispatch not proven" });
});

test("an inherited method of one name and arity spelled with other parameter types may be the same signature, so the interface may be functional and a lambda makes its bodies unknown", async () => {
  const base = java("Base.java", ["package app; public interface Base<T> { void send(T message); }"]);
  const port = java("Port.java", ["package app;", "public interface Port extends Base<String> {", " void close();", " void send(String message);", "}"]);
  const plain = java("Port.java", ["package app;", "public interface Port {", " void close();", " void send(String message);", " void send(Integer message);", "}"]);
  const lambda = java("Refs.java", ["package app; class Refs { Object task = java.util.stream.Stream.of(1).map(x -> x); }"]);
  const sender = java("Sender.java", ["package app;", "public class Sender implements Port {", " public void close() {}", " public void send(String message) {}", " public void send(Integer message) {}", "}"]);
  const closeOf = async (owner: SourceFile) => withoutCause((await createJavaNameBindings(createJavaParser, [owner, base, lambda, sender]).dispatchTargets([{ file: owner.path, line: 3, name: "close" }]))[0]!);

  assert.deepEqual(await closeOf(port), { kind: "unknown", reason: "dispatch not proven" });
  assert.deepEqual(await closeOf(plain), { kind: "bodies", bodies: [{ file: sender.path, start: 3, nameLine: 3 }] });
});

test("an abstract method a more specific interface declares again overrides the default it inherits, so it still counts against a functional interface", async () => {
  const base = java("Base.java", ["package app; public interface Base { default void close() {} }"]);
  const strict = java("Strict.java", ["package app; public interface Strict extends Base { void close(); }"]);
  const port = java("Port.java", ["package app;", "public interface Port extends Strict, Base {", " void send(String message);", "}"]);
  const lambda = java("Refs.java", ["package app; class Refs { Object task = java.util.stream.Stream.of(1).map(x -> x); }"]);

  assert.deepEqual(await targetsOf([base, strict, lambda, SENDER], port, 3), { kind: "bodies", bodies: [body(SENDER, 4)] });
});

test("overloads of one name and arity whose parameter types hold a type variable of their interface may merge under a type argument, so the interface and every one below it may be functional and a lambda makes the bodies unknown", async () => {
  const port = java("Port.java", ["package app;", " public interface Port<T> {", " void send(T s);", " void send(String s);", " }"]);
  const sub = java("Sub.java", ["package app;", " interface Sub extends Port<String> {", "}"]);
  const lambda = java("Refs.java", ["package app;", " class Refs {", " Sub p = s -> {", "}", ";", " }"]);
  const sender = java("Sender.java", ["package app;", " public class Sender implements Port<String> {", " public void send(String s) {", "}", " }"]);
  const mid = java("Mid.java", ["package app;", " interface Mid<T> extends Port {", " void accept(T s);", " void accept(String s);", " default void send(String s) {", "}", " default void close() {", "}", " }"]);
  const deeper = java("Sub.java", ["package app;", " interface Sub extends Mid<String> {", "}"]);

  assert.deepEqual(await targetsOf([sub, lambda, sender], port, 4), { kind: "unknown", reason: "dispatch not proven" });
  assert.deepEqual(await targetsOf([SENDER, mid, deeper, lambda]), { kind: "unknown", reason: "dispatch not proven" });
});

test("overloads of one name and arity whose parameter types mention a type parameter of the method, bounded or not, a wildcard or a parameterized type may be one abstract method, so a lambda makes the bodies unknown", async () => {
  const lambda = java("Refs.java", ["package app;", "class Refs { Sub p = s -> {}; }"]);
  const sub = java("Sub.java", ["package app;", "interface Sub extends Port<String> {}"]);
  const sender = java("Sender.java", ["package app;", "class Sender implements Port<String> { public void send(String s) {} }"]);
  const portWith = (overload: string) => java("Port.java", ["package app;", "interface Port<T> {", ` ${overload}`, " void send(String s);", "}"]);

  for (const overload of ["<U extends T> void send(U s);", "<U> void send(U s);", "void send(java.util.List<?> s);", "void send(java.util.List<String> s);"]) {
    assert.deepEqual(await targetsOf([sub, lambda, sender], portWith(overload), 4), { kind: "unknown", reason: "dispatch not proven" }, overload);
  }
});

test("a class below that declares the method's name over a parameter type the strict reading settles to another type declares an overload, so the bodies are unknown", async () => {
  const value = java("Value.java", ["package app;", "", "public class Value {}"]);
  const homonym = java("other/Value.java", ["package app.other;", "", "public class Value {}"]);
  const port = java("Port.java", ["package app;", "", "public interface Port {", "  void send(Value value);", "}"]);
  const base = java("Base.java", ["package app;", "", "public class Base implements Port {", "  public void send(Value value) {}", "}"]);
  const overload = java("other/Sub.java", ["package app.other;", "", "public class Sub extends app.Base {", "  public void send(Value value) {}", "}"]);
  const override = java("other/Sub.java", ["package app.other;", "", "import app.Value;", "", "public class Sub extends app.Base {", "  public void send(Value value) {}", "}"]);

  assert.deepEqual(await targetsOf([value, homonym, base, overload], port), { kind: "unknown", reason: "dispatch not proven" });
  assert.deepEqual(await targetsOf([value, homonym, base, override], port), { kind: "bodies", bodies: [body(base, 4), body(override, 6)] });
});

test("a type name nothing in the repository binds is one type only for files that read it from the same package and on-demand imports, and array dimensions tell signatures apart", async () => {
  const port = java("Port.java", ["package app;", "", "public interface Port {", "  void send(Text text);", "}"]);
  const near = java("Near.java", ["package app;", "", "public class Near implements Port {", "  public void send(Text text) {}", "}"]);
  const far = java("other/Far.java", ["package app.other;", "", "public class Far implements app.Port {", "  public void send(Text text) {}", "}"]);
  const arrays = java("Near.java", ["package app;", "", "public class Near implements Port {", "  public void send(Text[] text) {}", "}"]);

  assert.deepEqual(await targetsOf([near], port), { kind: "bodies", bodies: [body(near, 4)] });
  assert.deepEqual(await targetsOf([near, far], port), { kind: "unknown", reason: "dispatch not proven" });
  assert.deepEqual(await targetsOf([arrays], port), { kind: "unknown", reason: "dispatch not proven" });
});

test("a type variable in the method's signature is the type the class states for it, and a variable or a name the strict reading leaves unsettled is no certain one, so the bodies are unknown", async () => {
  const generic = java("Port.java", ["package app;", "", "public interface Port<T> {", "  void send(T value);", "}"]);
  const sender = java("Sender.java", ["package app;", "", "public class Sender implements Port<Text> {", "  public void send(Text value) {}", "}"]);
  const port = java("Port.java", ["package app;", "", "public interface Port {", "  void send(Text text);", "}"]);
  const listed = java("Listed.java", ["package app;", "", "public class Listed extends java.util.ArrayList<String> implements Port {", "  public void send(Text text) {}", "}"]);

  assert.deepEqual(await targetsOf([sender], generic), { kind: "bodies", bodies: [body(sender, 4)] });
  const inherited = java("Base.java", ["package app;", "", "public class Base {", "  public void send(Text value) {}", "}"]);
  const late = java("Sender.java", ["package app;", "", "public class Sender extends Base implements Port<Text> {}"]);
  assert.deepEqual(await targetsOf([inherited, late], generic), { kind: "bodies", bodies: [body(inherited, 4)] }, "the class that states the argument is below the one that declares the body");
  const relay = java("Sender.java", ["package app;", "", "public class Sender<U> implements Port<String> {", "  public void send(U value) {}", "}"]);
  assert.deepEqual(await targetsOf([relay], generic), { kind: "unknown", reason: "dispatch not proven" });
  assert.deepEqual(await targetsOf([listed], port), { kind: "unknown", reason: "dispatch not proven" });
});


test("global aspect veto reasons precede dynamic generators and owner annotations regardless of source order", async () => {
  const aspect = java("Hooks.java", ["package app; @Aspect class Hooks { @Around(\"bean(sender)\") Object run() { return null; } }"]);
  const proxy = java("ProxyUse.java", ["package app; class ProxyUse { Object p = java.lang.reflect.Proxy.newProxyInstance(null, null, null); }"]);
  const service = { ...PORT, content: PORT.content.replace("public interface Port", "@Service public interface Port") };
  for (const sources of [[SENDER, proxy, aspect], [aspect, proxy, SENDER]]) {
    assert.deepEqual(await targetsOf(sources, service), { kind: "unknown", reason: "aspect may replace the body" });
  }
  assert.deepEqual(await targetsOf([SENDER], service), { kind: "unknown", reason: "generated implementation" });
});

/** The bodies of a port annotated with Spring's `@Service` at line 6, beside the sources and context a case adds. */
async function serviceBodies({ sources = [], context = [], paths = [] }: { sources?: readonly SourceFile[]; context?: readonly SourceFile[]; paths?: readonly string[] } = {}): Promise<DispatchTargets> {
  const port = java("Port.java", ["package app;", "", "import org.springframework.stereotype.Service;", "", "@Service", "public interface Port {", "  void send(String message);", "  void close();", "}"]);
  const all = [port, SENDER, ...sources];
  const [targets] = await createJavaNameBindings(createJavaParser, all, [...all.map(({ path }) => path), ...paths], undefined, undefined, context).dispatchTargets([{ file: port.path, line: 7, name: "send" }]);
  return withoutCause(targets!);
}

const scanning = (annotation: string) => java("Config.java", ["package app;", "import org.mybatis.spring.annotation.MapperScan;", "import org.apache.ibatis.annotations.Mapper;", "import org.springframework.stereotype.Service;", annotation, "class Config {}"]);

test("a Spring stereotype on an interface registers the classes below it and implements nothing, whatever a mapper scan of other interfaces does", async () => {
  const RUNS = { kind: "bodies", bodies: [body(SENDER, 4)] };
  assert.deepEqual(await serviceBodies(), RUNS);
  assert.deepEqual(await serviceBodies({ sources: [scanning('@MapperScan("app.mappers")')] }), RUNS, "a package that does not hold the port");
  assert.deepEqual(await serviceBodies({ sources: [scanning('@MapperScan(basePackages = "app", annotationClass = Mapper.class)')] }), RUNS, "a marker the port does not carry");
});

test("a stereotype keeps its veto where a scan the sources configure may implement the interface, or the annotation is not Spring's", async () => {
  const GENERATED = { kind: "unknown", reason: "generated implementation" };
  for (const annotation of ['@MapperScan(basePackages = "app", annotationClass = Service.class)', '@MapperScan("app")', "@MapperScan", '@MapperScan("${mappers}")', "@MapperScan(basePackageClasses = Config.class)", '@tk.mybatis.spring.annotation.MapperScan("other")']) {
    assert.deepEqual(await serviceBodies({ sources: [scanning(annotation)] }), GENERATED, annotation);
  }
  const configured = java("Config.java", ["package app;", "class Config { Object scanner() { return new org.mybatis.spring.mapper.MapperScannerConfigurer(); } }"]);
  assert.deepEqual(await serviceBodies({ sources: [configured] }), GENERATED, "a scanner built in code");
  const xml = { path: "src/main/resources/beans.xml", content: '<bean class="org.mybatis.spring.mapper.MapperScannerConfigurer"/>' };
  assert.deepEqual(await serviceBodies({ context: [xml] }), GENERATED, "a scanner declared in XML");
  assert.deepEqual(await serviceBodies({ paths: ["src/main/webapp/WEB-INF/beans.xml"] }), GENERATED, "an XML configuration the reading does not hold");

  const own = java("own/Service.java", ["package app.own;", "public @interface Service {}"]);
  const port = java("Port.java", ["package app;", "", "import app.own.Service;", "@Service public interface Port {", "  void send(String message);", "  void close();", "}"]);
  assert.deepEqual(await targetsOf([SENDER, own], port, 5), GENERATED, "the repository's own annotation");
});

test("an annotation type in the sources is read like any type declaration: a class implementing it keeps other owners' bodies, and its elements name no body", async () => {
  const marker = java("Marker.java", ["package app;", "", "public @interface Marker {", "  String value();", "}"]);
  const tagged = java("Tagged.java", ["package app;", "", "public class Tagged extends Sender implements Marker {", "  public String value() { return \"\"; }", "  public Class<? extends java.lang.annotation.Annotation> annotationType() { return Marker.class; }", "}"]);

  assert.deepEqual(await targetsOf([SENDER, marker, tagged]), { kind: "bodies", bodies: [body(SENDER, 4)] });
  const [element] = await createJavaNameBindings(createJavaParser, [PORT, SENDER, marker, tagged]).dispatchTargets([{ file: marker.path, line: 4, name: "value" }]);
  assert.deepEqual(withoutCause(element!), { kind: "unknown", reason: "dispatch not proven" });
});

/** Reads `owner.method` over `sources` with the syntax trees alive for `use`. */
async function reading<T>(sources: readonly SourceFile[], owner: string, method: string, use: (read: { project: ReturnType<typeof createJavaProject>; hierarchy: NonNullable<ReturnType<typeof hierarchyOf>>; type: any; method: any }) => T): Promise<T> {
  const parser = await createJavaParser();
  return withJavaSources(parser, (parse) => {
    const { files } = parse(sources);
    const project = createJavaProject(files);
    const hierarchy = hierarchyOf(files, project);
    if (hierarchy === undefined) throw new Error("hierarchy vetoed");
    const type = project.types.find((candidate) => candidate.name === owner)!;
    return use({ project, hierarchy, type, method: type.methods.find((candidate) => candidate.name === method)! });
  });
}

test("the owner states the candidate bodies of a vetoed closure and the port still answers unknown", async () => {
  const port = java("Port.java", ["package app;", "", "public interface Port {", "  void send(String m);", "}"]);
  const sender = java("Sender.java", ["package app;", "", "public class Sender implements Port {", "  public void send(String m) {}", "}"]);
  const lambda = java("Tasks.java", ["package app;", "", "class Tasks {", "  Object task = java.util.stream.Stream.of(1).map(x -> x);", "}"]);

  assert.deepEqual(await targetsOf([sender, lambda], port), { kind: "unknown", reason: "dispatch not proven" });
  await reading([port, sender, lambda], "Port", "send", ({ project, hierarchy, method }) => {
    const impl = project.types.find((candidate) => candidate.name === "Sender")!;
    const closure = closureOf(method, hierarchy);
    assert.equal(closure.kind, "vetoed");
    assert.equal(closure.kind === "vetoed" ? closure.reason : undefined, "dispatch not proven");
    assert.equal(closure.candidates.length, 1, "the candidate a veto hides is the body the port refuses to state");
    assert.equal(closure.candidates[0]!.receiver, impl);
    assert.equal(closure.candidates[0]!.method, impl.methods[0]);
  });
});

test("a closed owner keeps both candidate bodies in file and line order, and the port answers them unchanged", async () => {
  const loud = java("Loud.java", ["package app;", "", "public class Loud extends Sender {", "  @Override", "  public void send(String message) {}", "}"]);
  const quiet = java("Quiet.java", ["package app;", "", "public class Quiet extends Sender {}"]);

  assert.deepEqual(await targetsOf([SENDER, loud, quiet]), { kind: "bodies", bodies: [{ file: loud.path, start: 4, nameLine: 5 }, body(SENDER, 4)] });
  await reading([PORT, SENDER, loud, quiet], "Port", "send", ({ hierarchy, method }) => {
    const closure = closureOf(method, hierarchy);
    assert.equal(closure.kind, "closed");
    assert.deepEqual(closure.candidates.map(({ method: body, receiver }) => `${receiver.name}.${body.owner.name}`), ["Loud.Loud", "Quiet.Sender", "Sender.Sender"]);
  });
});

test("two files of one text at two paths are two implementations, read with or without a parse hold", async () => {  const impl = (module: string): SourceFile => ({ path: `${module}/src/main/java/app/Sender.java`, content: SENDER.content });
  const twins = [impl("m1"), impl("m2")];
  const holds = createJavaTreeHolds();
  const hold = holds.open();
  const kept = hold.keep([PORT, ...twins]);
  try {
    const [held] = await createJavaNameBindings(() => createJavaParser(holds), kept).dispatchTargets([{ file: PORT.path, line: 4, name: "send" }]);
    assert.deepEqual(held, { kind: "bodies", bodies: twins.map((twin) => body(twin, 4)) });
    assert.deepEqual(await targetsOf(twins), held);
  } finally {
    hold.release();
  }
});

test("an aspect vetoes dispatch only where a pointcut of the closed subset may match the bodies, and everywhere when any pointcut is outside it", async () => {
  const advising = (...pointcuts: string[]) => java("Hooks.java", ["package app;", "@Aspect class Hooks {", ...pointcuts.map((pointcut, index) => `  @Around(${JSON.stringify(pointcut)}) Object a${index}() { return null; }`), "}"]);
  const repository = { ...SENDER, content: SENDER.content.replace("public class Sender", "@org.springframework.stereotype.Repository public class Sender") };
  const timed = { ...SENDER, content: SENDER.content.replace("  public void send", "  @Timed public void send") };
  const VETO: DispatchTargets = { kind: "unknown", reason: "aspect may replace the body" };
  const RUNS: DispatchTargets = { kind: "bodies", bodies: [body(SENDER, 4)] };

  for (const pointcut of ["within(@org.springframework.stereotype.Repository *)", "@within(Repository)", "@annotation(Timed)", "execution(* other..*.*(..))", "within(other.*)", "within(app.Port) && execution(* app..*.close(..))", "execution(@Timed * *(..))", "bean(sender) && within(other.*)"]) {
    assert.deepEqual(await targetsOf([SENDER, advising(pointcut)]), RUNS, pointcut);
  }
  assert.deepEqual(await targetsOf([repository, advising("within(@org.springframework.stereotype.Repository *)")]), VETO);
  assert.deepEqual(await targetsOf([repository, advising("@within(Repository)")]), VETO);
  assert.deepEqual(await targetsOf([timed, advising("@annotation(com.acme.Timed)")]), VETO);
  for (const pointcut of ["execution(* app.Sender.send(..))", "execution(public * app..*.*(..))", "within(app.*)", "within(other.*) || execution(* *(..))"]) {
    assert.deepEqual(await targetsOf([SENDER, advising(pointcut)]), VETO, pointcut);
  }
  for (const pointcut of ["bean(sender)", "!within(other.*)", "monitored()", "@annotation(timed)", "within(Sender)", "within(app.Port+)", "args(String)"]) {
    assert.deepEqual(await targetsOf([SENDER, advising("execution(* other..*.*(..))", pointcut)]), VETO, pointcut);
  }
  const timedClose = { ...SENDER, content: SENDER.content.replace("  public void close", "  @Timed public void close") };
  assert.deepEqual(await targetsOf([timedClose, advising("@annotation(Timed)")]), { kind: "bodies", bodies: [body(timedClose, 4)] }, "another method carries the annotation");
  const base = java("Base.java", ["package app;", "", "@Repository public class Base {", "  public void send(String message) {}", "}"]);
  const inherits = java("Leaf.java", ["package app;", "", "public class Leaf extends Base implements Port {", "  public void close() {}", "}"]);
  assert.deepEqual(await targetsOf([base, inherits, advising("@within(Repository)")]), VETO, "the body a class inherits is declared by an annotated class above it");
  const based = { ...SENDER, content: SENDER.content.replace("public class Sender implements Port", "public class Sender implements Port, java.io.Serializable") };
  const close = async (pointcut: string) => withoutCause((await createJavaNameBindings(createJavaParser, [PORT, based, advising(pointcut)]).dispatchTargets([{ file: PORT.path, line: 5, name: "close" }]))[0]!);
  assert.deepEqual(await close("@within(Repository)"), VETO, "a supertype outside the repository may carry an inherited annotation");
  assert.deepEqual(await close("within(other.*)"), { kind: "bodies", bodies: [body(based, 5)] });
  const introduced = java("Hooks.java", ["package app;", "@Aspect class Hooks {", "  @DeclareParents(value = \"other.*\", defaultImpl = Object.class) static Port mixin;", "}"]);
  assert.deepEqual(await targetsOf([SENDER, introduced]), VETO);
});

const ASPECTS = new URL("./fixtures/aspects/", import.meta.url);

function aspectSources(replace: (content: string) => string = (content) => content): SourceFile[] {
  return readdirSync(ASPECTS).map((name) => ({ path: `src/main/java/app/${name}`, content: replace(readFileSync(new URL(name, ASPECTS), "utf8")) }));
}

async function createTargets(sources: readonly SourceFile[]): Promise<DispatchTargets> {
  const service = sources.find(({ path }) => path.endsWith("/ProductService.java"))!;
  const [targets] = await createJavaNameBindings(createJavaParser, sources).dispatchTargets([{ file: service.path, line: 4, name: "create" }]);
  return withoutCause(targets!);
}

test("an advice that cannot replace the body vetoes nothing, whether its pointcut is readable, named or unread; an around advice keeps its veto where its pointcut may select the body", async () => {
  const impl = aspectSources().find(({ path }) => path.endsWith("/ProductServiceImpl.java"))!;
  const RUNS: DispatchTargets = { kind: "bodies", bodies: [{ file: impl.path, start: 4, nameLine: 4 }] };
  const VETO: DispatchTargets = { kind: "unknown", reason: "aspect may replace the body" };
  const advised = (kind: string, pointcut: string) => aspectSources((content) => content.replace('@AfterReturning("changes()")', `@${kind}(${JSON.stringify(pointcut)})`));

  for (const kind of ["Before", "After", "AfterReturning", "AfterThrowing"]) {
    for (const pointcut of ["changes()", "bean(productService)", "execution(* app.ProductServiceImpl.create(..))"]) {
      assert.deepEqual(await createTargets(advised(kind, pointcut)), RUNS, `${kind} ${pointcut}`);
    }
  }
  assert.deepEqual(await createTargets(advised("Around", "missing()")), VETO, "an unread around pointcut vetoes the repository");
  assert.deepEqual(await createTargets(advised("Around", "changes()")), RUNS, "a named pointcut that selects another method leaves the body");
  assert.deepEqual(await createTargets(advised("Around", "execution(* app.ProductServiceImpl.create(..))")), VETO, "a readable around pointcut that selects the body vetoes it");
  assert.deepEqual(await createTargets(aspectSources((content) => content.replace("  void audit() {}", "  void audit() {}\n  @Around(\"execution(* other..*.*(..))\") Object wrap() { return null; }"))), RUNS, "an around advice that selects other types leaves the body");
});

const at = (source: SourceFile, line: number, construct: string) => `${source.path}:${line} ${construct}`;

test("a refusal rooted in a generator names the annotation, the outside supertype or the JDK API that implements at run time", async () => {
  const mapped = { ...PORT, content: PORT.content.replace("public interface Port {", "@Mapper\npublic interface Port {") };
  const routed = { ...PORT, content: PORT.content.replace("  void send(String message);", "  @Deprecated @Get(\"/x\") void send(String message);") };
  assert.deepEqual(await causeOf([SENDER], mapped, 5), [at(mapped, 3, "annotation")], "the owner's annotation");
  assert.deepEqual(await causeOf([SENDER], routed), [at(routed, 4, "annotation")], "the method's annotation, not the language's own");

  const framework = { ...PORT, content: PORT.content.replace("public interface Port {", "public interface Port extends org.springframework.data.repository.Repository<String, Long> {") };
  assert.deepEqual(await causeOf([SENDER], framework), [at(framework, 3, "outside-supertype")]);

  const proxy = java("Proxies.java", ["package app;", "", "import java.lang.reflect.Proxy;", "", "class Proxies {", "  Object make() { return Proxy.newProxyInstance(null, null, null); }", "}"]);
  assert.deepEqual(await causeOf([SENDER, proxy]), [at(proxy, 3, "dynamic-implementation"), at(proxy, 6, "dynamic-implementation")], "the import and the use of the name");
});

test("a refusal rooted in the hierarchy names the unsettled clause, the unplaced class, the other kind of type or the class with no single body", async () => {
  const elsewhere = java("other/Stranger.java", ["package app.other;", "", "public class Stranger implements Port {", "  public void send(String message) {}", "  public void close() {}", "}"]);
  assert.deepEqual(await causeOf([SENDER, elsewhere]), [at(elsewhere, 3, "unsettled-supertype")]);

  const anonymous = java("Anonymous.java", ["package app;", "", "class Anonymous {", "  Port port = new Sender() {", "    public void send(String message) {}", "  };", "}"]);
  const local = java("Local.java", ["package app;", "", "class Local {", "  void run() {", "    class Inline implements Port { public void send(String m) {} public void close() {} }", "  }", "}"]);
  assert.deepEqual(await causeOf([SENDER, anonymous]), [at(anonymous, 4, "unplaced-class")]);
  assert.deepEqual(await causeOf([SENDER, local]), [at(local, 5, "unplaced-class")]);

  const kinds = java("Kinds.java", ["package app;", "", "enum Kinds implements Port {", "  ONE;", "  public void send(String message) {}", "  public void close() {}", "}"]);
  assert.deepEqual(await causeOf([SENDER, kinds]), [at(kinds, 3, "other-type")]);

  const listed = java("Listed.java", ["package app;", "", "import java.util.ArrayList;", "", "public class Listed extends ArrayList<String> implements Port {", "  public void close() {}", "}"]);
  assert.deepEqual(await causeOf([SENDER, listed]), [at(listed, 5, "no-single-body")]);
});

test("a function value that may implement the port is a cause, awaiting the JDK only when it is an argument of a library call and none is declared", async () => {
  const single = java("Port.java", ["package app;", "", "public interface Port {", "  void send(String message);", "}"]);
  const sender = java("Sender.java", ["package app;", "", "public class Sender implements Port {", "  public void send(String message) {}", "}"]);
  const lambda = java("Tasks.java", ["package app;", "", "class Tasks {", "  Object task = java.util.stream.Stream.of(1).map(x -> x);", "  Object other = (java.util.function.Supplier<String>) () -> \"\";", "  var open = (Runnable & java.io.Serializable) () -> {};", "}"]);
  assert.deepEqual(await causeOf([sender, lambda], single), [at(lambda, 4, FUNCTION_VALUE_AWAITS_JDK)], "a value cast to a library type implements none of the closure");
  const unsettled = java("Tasks.java", ["package app;", "", "class Tasks {", "  void run() { var task = () -> 1; }", "}"]);
  assert.deepEqual(await causeOf([sender, unsettled], single), [at(unsettled, 4, "function-value")], "a context no JDK settles");
});

test("a refusal rooted in an aspect names the around advice that selects the body, or the one the closed subset cannot read", async () => {
  const advising = (...pointcuts: string[]) => java("Hooks.java", ["package app;", "@Aspect class Hooks {", ...pointcuts.map((pointcut, index) => `  @Around(${JSON.stringify(pointcut)}) Object a${index}() { return null; }`), "}"]);
  const selects = advising("execution(* other..*.*(..))", "execution(* app.Sender.send(..))");
  assert.deepEqual(await causeOf([SENDER, selects]), [at(selects, 4, "advice")], "only the advice whose pointcut selects the body");
  const unreadable = advising("execution(* other..*.*(..))", "bean(sender)");
  assert.deepEqual(await causeOf([SENDER, unreadable]), [at(unreadable, 4, "advice")], "the advice whose pointcut leaves the closed subset");
  const introduced = java("Hooks.java", ["package app;", "@Aspect class Hooks {", "  @DeclareParents(value = \"other.*\", defaultImpl = Object.class) static Port mixin;", "}"]);
  assert.deepEqual(await causeOf([SENDER, introduced]), [at(introduced, 3, "advice")]);
});

test("unproven aspect annotations keep the conservative around dispatch veto", async () => {
  const customAspect = java("example/Aspect.java", ["package example; public @interface Aspect {}"]);
  const customAround = java("example/Around.java", ["package example; public @interface Around { String value(); }"]);
  const aspect = java("Audit.java", ["package app;", "@example.Aspect class Audit {", "  @example.Around(\"execution(* app.Sender.*(..))\") Object around() { return null; }", "}"]);
  assert.deepEqual(await targetsOf([SENDER, aspect, customAspect, customAround]), { kind: "unknown", reason: "aspect may replace the body" });
});
