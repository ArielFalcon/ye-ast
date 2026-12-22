import assert from "node:assert/strict";
import test from "node:test";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { withJavaSources } from "./java-project.ts";
import { createJavaProject } from "./java-symbols.ts";
import { readHierarchy } from "./java-dispatch-targets.ts";
import { advisedCallOf, adviceReadingOf, createJavaAdvice, readAspects } from "./java-advice.ts";
import { SPRING_INVOCATIONS } from "./spring-invocations.ts";

const files = [
  { path: "src/main/java/app/OrderService.java", content: `package app;
import org.springframework.stereotype.Service;
@Service public class OrderService {
  public void place(String id) {}
  private void check() {}
  @Audited public void cancel(String id) {}
}` },
  { path: "src/main/java/app/Audited.java", content: "package app;\npublic @interface Audited {}" },
  { path: "src/main/java/app/AuditAspect.java", content: `package app;
import org.aspectj.lang.annotation.*;
import org.springframework.stereotype.Component;
@Aspect @Component public class AuditAspect {
  @Before("execution(* app.OrderService.*(..))") public void before() {}
  @AfterReturning("@annotation(app.Audited)") public void audited() {}
  @After("within(app..*)") public void after() {}
  @Around("execution(public * app.OrderService.place(String))") public Object around(org.aspectj.lang.ProceedingJoinPoint p) throws Throwable { return p.proceed(); }
  @Before("named()") public void unreadable() {}
}` },
];

test("pointcuts distinguish selected, possible and excluded bodies", async () => {
  const parser = await createJavaParser();
  withJavaSources(parser, (parse) => {
    const parsed = parse(files).files;
    const project = createJavaProject(parsed);
    const hierarchy = readHierarchy(parsed, project);
    const reading = readAspects(parsed, project, SPRING_INVOCATIONS.rows);
    const service = project.types.find((type) => type.name === "OrderService")!;
    const selections = (name: string) => reading.advice.map((advice) => advice.select(service.methods.find((method) => method.name === name)!, hierarchy));
    assert.deepEqual(selections("place"), ["selects", "no", "selects", "may"]);
    assert.deepEqual(selections("check"), ["may", "no", "may", "no"]);
    assert.deepEqual(selections("cancel"), ["selects", "selects", "selects", "no"]);
    assert.equal(reading.unread.length, 1);
    assert.deepEqual(reading.escapes, []);
  });
});

test("advice capability reports possible and unread selections", async () => {
  const [answer] = await createJavaAdvice(createJavaParser, files, files.map(({ path }) => path), undefined, {}, readHierarchy)([{ file: files[0]!.path, line: 4, name: "place" }]);
  assert.equal(answer?.kind, "read");
  if (answer?.kind !== "read") return;
  assert.deepEqual(answer.undecided, [`${files[2]!.path}:5 advice`, `${files[2]!.path}:7 advice`, `${files[2]!.path}:8 advice`]);
  assert.deepEqual(answer.unread, [`${files[2]!.path}:9 advice`]);

});

test("only bound AspectJ annotations prove that an advice runs", async () => {
  const target = { path: "app/Service.java", content: "package app; class Service { public void run() {} }" };
  const custom = [
    { path: "example/Aspect.java", content: "package example; public @interface Aspect {}" },
    { path: "example/Before.java", content: "package example; public @interface Before { String value(); }" },
  ];
  const variants = [
    { name: "custom aspect", aspect: "example.Aspect", advice: "org.aspectj.lang.annotation.Before", proven: false },
    { name: "custom advice", aspect: "org.aspectj.lang.annotation.Aspect", advice: "example.Before", proven: false },
    { name: "unscanned AspectJ", bean: false, aspect: "org.aspectj.lang.annotation.Aspect", advice: "org.aspectj.lang.annotation.Before", proven: false },
    { name: "qualified AspectJ", aspect: "org.aspectj.lang.annotation.Aspect", advice: "org.aspectj.lang.annotation.Before", proven: true },
    { name: "imported AspectJ", aspect: "Aspect", advice: "Before", proven: true, imports: "import org.aspectj.lang.annotation.Aspect; import org.aspectj.lang.annotation.Before;" },
  ];
  for (const variant of variants) {
    const source = { path: "app/Logging.java", content: `package app; ${variant.imports ?? ""} import org.springframework.stereotype.Component;
@${variant.aspect} ${variant.bean === false ? "" : "@Component"} class Logging {
  @${variant.advice}("execution(* app.Service.*(..))") void before() {}
}` };
    const input = [target, ...custom, source];
    const parser = await createJavaParser();
    withJavaSources(parser, (parse) => {
      const parsed = parse(input).files;
      const project = createJavaProject(parsed);
      const hierarchy = readHierarchy(parsed, project);
      const reading = readAspects(parsed, project, SPRING_INVOCATIONS.rows);
      const method = project.types.find((type) => type.name === "Service")!.methods[0]!;
      assert.deepEqual(reading.advice.map((advice) => advice.select(method, hierarchy)), [variant.proven ? "selects" : "may"], variant.name);
    });
  }
});

const IMPORTS = "import org.aspectj.lang.annotation.*; import org.springframework.stereotype.Component; import org.springframework.stereotype.Repository; import org.springframework.stereotype.Service;";
const source = (path: string, content: string) => ({ path: `src/main/java/${path}.java`, content });
const ORDERS = [
  source("app/core/OrderService", `package app.core; ${IMPORTS} @Service public class OrderService { public void place(String id, Order order) {} public void clear() {} public void add(Object[] all, int count) {} public void append(Order first, other.Missing.Line line, Unknown last) {} public void index(java.util.Map<String, Order> all) {} }`),
  source("app/core/Order", "package app.core; public class Order {}"),
  source("app/web/OrderView", "package app.web; public class OrderView implements java.util.function.Supplier<String> { public String get() { return null; } }"),
];

/** What one advice over `pointcut` selects at `Type.method`, and whether the dispatch veto may join there; `unread` when the pointcut is not read. */
async function selectionOf(pointcut: string, target: string, extra: readonly { path: string; content: string }[] = ORDERS, aspect: { members?: string; parameters?: string; header?: string } = {}): Promise<{ selects: string; joins: boolean } | "unread"> {
  const parser = await createJavaParser();
  const text = pointcut.startsWith("=") ? pointcut.slice(1) : JSON.stringify(pointcut);
  const advising = source("app/audit/Audit", `package app.audit; ${IMPORTS} import app.shared.*; import app.core.Order;
@Aspect @Component public class Audit ${aspect.header ?? ""} { ${aspect.members ?? ""} @Before(${text}) public void run(${aspect.parameters ?? ""}) {} }`);
  return withJavaSources(parser, (parse) => {
    const { files: parsed, unparsed } = parse([...extra, advising]);
    assert.deepEqual(unparsed, []);
    const project = createJavaProject(parsed);
    const hierarchy = readHierarchy(parsed, project);
    const advice = readAspects(parsed, project, SPRING_INVOCATIONS.rows).advice.find(({ method }) => method.name === "run");
    if (advice === undefined) return "unread" as const;
    const [owner, name] = target.split(".");
    const method = project.types.find((type) => type.name === owner)!.methods.find((candidate) => candidate.name === name)!;
    return { selects: advice.select(method, hierarchy), joins: advice.mayJoin(advisedCallOf(method, hierarchy, project)) };
  });
}
const selects = async (...asked: Parameters<typeof selectionOf>): Promise<string> => {
  const answer = await selectionOf(...asked);
  return answer === "unread" ? answer : answer.selects;
};

test("a named pointcut is read where the aspect, its superclass or another class declares it, over constant text", async () => {
  const shared = [
    ...ORDERS,
    source("app/shared/Layers", `package app.shared; ${IMPORTS} public class Layers { static final String CORE = "within(app.core"; @Pointcut(CORE + "..*)" + " || within(app.none..*)") public void core() {} }`),
    source("app/shared/Base", `package app.shared; ${IMPORTS} public abstract class Base { @Pointcut("within(app.core..*)") public void inherited() {} }`),
  ];
  const members = '@Pointcut("""\n within(app.core..*)\n || within(app.none..*)\n """) void own() {} @Pointcut("own() && within(@org.springframework.stereotype.Service *)") void nested() {}';
  for (const pointcut of ["own()", "nested()", "Layers.core()", "app.shared.Layers.core()", "inherited()"]) {
    const read = (target: string) => selects(pointcut, target, shared, { members, header: "extends Base" });
    assert.deepEqual([await read("OrderService.place"), await read("OrderView.get")], ["selects", "no"], pointcut);
  }
});

test("a cyclic, missing or overloaded name, a pointcut with no text and a text that does not parse stay unread", async () => {
  const members = '@Pointcut("second()") void first() {} @Pointcut("first()") void second() {} @Pointcut("within(app..*)") void twice() {} @Pointcut("within(app..*)") void twice(int a) {} void plain() {} @Pointcut("") void open() {}';
  for (const pointcut of ["first()", "missing()", "Absent.core()", "twice()", "plain()", "open()", "within(app..*) &&", "within(app..*"]) assert.equal(await selects(pointcut, "OrderService.place", ORDERS, { members }), "unread", pointcut);
});

test("a designator without a proof is possible and never discards what the other conjuncts exclude; alone it is unread", async () => {
  for (const open of ["bean(orders)", "this(app.core.Order)", "call(* *(..))", "within(app.core..* && !app.web..*)", "@annotation(unbound)", "execution(* (@app.Marked *).*(..))", "missing()"]) {
    for (const conjunct of [open, `!${open}`]) assert.deepEqual([await selects(`${conjunct} && within(app.core..*)`, "OrderView.get"), await selects(`${conjunct} && within(app.core..*)`, "OrderService.place")], ["no", "may"], conjunct);
    for (const alone of [open, `!${open}`, `${open} || within(app.core..*)`, `${open} && !${open}`]) assert.equal(await selects(alone, "OrderView.get"), "unread", alone);
  }
});

test("a negation is the opposite of a proof, and the words Spring accepts stand for the operators", async () => {
  assert.deepEqual([await selects("!within(app.core..*)", "OrderService.place"), await selects("!within(app.core..*)", "OrderView.get"), await selects("!within(OrderView)", "OrderView.get"), await selects("within(app..*) and not within(app.core..*) or within(app.none..*)", "OrderView.get")], ["no", "selects", "may", "selects"]);
});

test("within asks the type that declares the body and the types written around it, never its supertypes or subtypes", async () => {
  const types = [
    source("app/Marked", "package app; import java.lang.annotation.*; @Inherited public @interface Marked {}"),
    source("app/Plain", "package app; import java.lang.annotation.*; @Retention(RetentionPolicy.RUNTIME) public @interface Plain {}"),
    source("app/Base", "package app; public class Base { public void base() {} }"),
    source("app/Below", `package app; ${IMPORTS} @Repository @Marked @Plain public class Below extends Base implements Runnable { public void run() {} static class Inner { public void inner() {} } }`),
    source("app/Lowest", "package app; public class Lowest extends Below { public void lowest() {} }"),
    source("app/Library", "package app; public class Library extends org.lib.Outside { public void library() {} }"),
  ];
  const read = (pointcut: string, target: string) => selects(pointcut, target, types);
  const repository = "org.springframework.stereotype.Repository";
  assert.deepEqual([await read(`within(@${repository} *)`, "Base.base"), await read(`within(@${repository} *)`, "Below.run"), await read(`within(@${repository} *)`, "Inner.inner"), await read(`within(@${repository} *)`, "Lowest.lowest"), await read(`within(@${repository} *)`, "Library.library")], ["no", "selects", "selects", "no", "no"]);
  assert.deepEqual([await read("within(app.Below)", "Inner.inner"), await read("within(app.Below)", "Lowest.lowest"), await read("within(app.Below+)", "Lowest.lowest")], ["selects", "no", "selects"]);
  assert.equal(await read(`@within(${repository})`, "Inner.inner"), "no", "@within asks the declaring type alone");
  assert.deepEqual([await read("@within(app.Marked)", "Lowest.lowest"), await read("@within(app.Plain)", "Lowest.lowest"), await read("@within(org.lib.Traced)", "Library.library")], ["selects", "no", "may"], "only an inherited annotation reaches a subclass");
});

test("the dispatch veto asks every type the body may belong to", async () => {
  const types = [
    source("app/Port", "package app; public interface Port { void send(); }"),
    source("app/Sender", `package app; ${IMPORTS} @Repository public class Sender implements Port { public void send() {} }`),
  ];
  const joins = async (pointcut: string) => {
    const answer = await selectionOf(pointcut, "Port.send", types);
    return answer !== "unread" && answer.joins;
  };
  assert.deepEqual([await joins("within(@org.springframework.stereotype.Repository *)"), await joins("execution(* app.Sender.send(..))"), await joins("within(@org.springframework.stereotype.Service *)")], [true, true, false]);
});

test("an execution compares its parameter patterns with the written types", async () => {
  const place = async (parameters: string) => selects(`execution(* app.core.OrderService.place(${parameters}))`, "OrderService.place");
  for (const parameters of ["..", "*, *", "String, ..", "java.lang.String, app.core.Order", "*, app..*", "..,app.core.Order"]) assert.equal(await place(parameters), "selects", parameters);
  for (const parameters of ["", "*", "*, *, *", "Integer, ..", "java.util.String, *", "*, app.web.Order", "*, app.core.Order[]", "java.util.List<String>, *"]) assert.equal(await place(parameters), "no", parameters);
  for (const parameters of ["*, Order", "*, app.core.Order+", "*, (app.core.Order || app.web.Order)"]) assert.equal(await place(parameters), "may", parameters);
  assert.deepEqual([await selects("execution(* add(Object[], int))", "OrderService.add"), await selects("execution(* add(Object, int))", "OrderService.add"), await selects("execution(* append(.., app.lib.Unknown))", "OrderService.append"), await selects("execution(* index(java.util.Map<String, app.core.Order>))", "OrderService.index"), await selects("execution(app.core.OrderService.new(..))", "OrderService.add")], ["selects", "no", "may", "may", "no"]);
});

test("a type variable and an unsettled supertype leave an execution possible, a settled one outside the repository does not", async () => {
  const types = [
    source("app/Port", "package app; public interface Port<T> { void send(T value); }"),
    source("app/Generic", "package app; public class Generic<T> implements Port<T> { public void send(T value) {} }"),
    source("app/Settled", "package app; public class Settled implements java.io.Closeable { public void send(String value) {} }"),
    source("app/Open", "package app; import other.*; import more.*; public class Open implements Elsewhere { public void send(String value) {} }"),
  ];
  const read = (target: string) => selects("execution(* app.Port.send(String))", target, types);
  assert.deepEqual([await read("Generic.send"), await read("Settled.send"), await read("Open.send")], ["may", "no", "may"]);
});

test("target and @target ask the classes an instance may have, args asks the count", async () => {
  const types = [
    source("app/Port", "package app; public interface Port {}"),
    source("app/Base", "package app; public class Base { public void base(int a) {} }"),
    source("app/Below", `package app; ${IMPORTS} @Service public class Below extends Base implements Port { public void below() {} }`),
    source("app/Other", "package app; public class Other { public void other() {} }"),
  ];
  const service = "@target(org.springframework.stereotype.Service)";
  const read = (pointcut: string, target: string) => selects(pointcut, target, types);
  assert.deepEqual([await read(service, "Below.below"), await read(service, "Base.base"), await read(service, "Other.other")], ["selects", "may", "no"]);
  assert.deepEqual([await read("target(app.Port)", "Below.below"), await read("target(app.Port)", "Base.base"), await read("target(app.Port)", "Other.other")], ["selects", "may", "no"]);
  assert.deepEqual([await read("args(..)", "Base.base"), await read("args(count)", "Base.base"), await read("args(count)", "Other.other")], ["selects", "may", "no"]);
});

test("an annotation designator over a bound parameter asks the parameter's type on the body's own method", async () => {
  const types = [
    source("app/shared/Audited", "package app.shared; public @interface Audited {}"),
    source("app/Task", "package app; import app.shared.Audited; public class Task { @Audited public void own() {} public void own(int a) {} public void other() {} }"),
    source("app/Special", "package app; public class Special extends Task { public void other() {} public void own() {} }"),
  ];
  const read = (target: string) => selects("@annotation(audited)", target, types, { parameters: "Audited audited" });
  assert.deepEqual([await read("Task.own"), await read("Task.other"), await read("Special.own")], ["selects", "no", "no"]);
});

/** What the port answers for `Type.member` of `sources`, a constructor being `Type.Type`; an advice place by its line. */
async function adviceAt(sources: readonly { path: string; content: string }[], file: string, line: number, name: string, paths = sources.map(({ path }) => path)) {
  const [answer] = await createJavaAdvice(createJavaParser, sources, paths, undefined, {}, readHierarchy)([{ file: `src/main/java/${file}.java`, line, name }]);
  return answer;
}
const NOTHING = { kind: "read", undecided: [], unread: [] };

test("a constructor and a method the repository implements are no join points; a method implemented at run time is read from its interface", async () => {
  const sources = [
    source("app/Store", `package app; ${IMPORTS}
@Repository
public interface Store {
  Order find(String id);
}`),
    source("app/Port", "package app;\npublic interface Port {\n  void send();\n}"),
    source("app/Sender", "package app;\npublic class Sender implements Port {\n  public Sender() {}\n  public void send() {}\n}"),
    source("app/Audit", `package app; ${IMPORTS}
@Aspect @Component public class Audit {
  @Before("execution(* app..*(..))") void before() {}
  @Before("within(app..*)") void inside() {}
  @Before("within(@org.springframework.stereotype.Repository *)") void repositories() {}
  @Before("absent()") void unreadable() {}
}`),
  ];
  const audit = "src/main/java/app/Audit.java";
  assert.deepEqual(await adviceAt(sources, "app/Sender", 3, "Sender"), NOTHING);
  assert.deepEqual(await adviceAt(sources, "app/Port", 3, "send"), NOTHING);
  assert.deepEqual(await adviceAt(sources, "app/Store", 4, "find"), { kind: "read", undecided: [`${audit}:3 advice`, `${audit}:5 advice`], unread: [`${audit}:6 advice`] }, "a class made at run time is written in no package of the pattern");
  assert.deepEqual(await adviceAt(sources, "app/Sender", 4, "send"), { kind: "read", undecided: [`${audit}:3 advice`, `${audit}:4 advice`], unread: [`${audit}:6 advice`] });
});

test("a source that is not read is a cause only when it may hold an aspect or an aspect is read", async () => {
  const service = source("app/Task", "package app;\npublic class Task { public void run() {} }");
  const broken = source("app/Broken", "package app;\nclass {");
  const body = source("app/Body", "package app;\nclass Body { void run() { int x = ; } }");
  const aspect = source("app/Audit", `package app; ${IMPORTS}
@Aspect @Component class Audit { @Before("within(other..*)") void before() {} }`);
  const brokenAspect = source("app/Broken", "package app;\n@Aspect class {");
  const twin = "src/main/kotlin/app/Twin.kt";
  const read = (sources: readonly { path: string; content: string }[], paths?: string[]) => adviceAt(sources, "app/Task", 2, "run", paths);
  const unparsed = { kind: "unparsed-source", path: broken.path, line: 2, reach: "repository" };
  assert.deepEqual(await read([service, broken, body]), NOTHING);
  assert.deepEqual(await read([service, brokenAspect]), { ...NOTHING, causes: [unparsed] });
  assert.deepEqual(await read([service, broken, aspect]), { ...NOTHING, causes: [unparsed] }, "the pointcut may name a type the source declares");
  assert.deepEqual(await read([service, body, aspect]), NOTHING, "an error inside a body leaves the declarations read");
  assert.deepEqual(await read([service], [service.path, twin]), { ...NOTHING, causes: [{ kind: "unread-source", path: twin, line: 1, reach: "repository" }] });
});

test("every reader of a project's advice shares one reading of its aspects and of its hierarchy, which none is read for without a selection", async () => {
  const parser = await createJavaParser();
  withJavaSources(parser, (parse) => {
    const parsed = parse(files).files;
    const project = createJavaProject(parsed);
    let hierarchies = 0;
    const read = () => adviceReadingOf(parsed, project, (...over) => (hierarchies++, readHierarchy(...over)));
    const first = read();
    assert.equal(hierarchies, 0);
    assert.equal(first.hierarchy(), read().hierarchy());
    assert.equal(hierarchies, 1);
    assert.equal(first.aspects, read().aspects);
  });
});
