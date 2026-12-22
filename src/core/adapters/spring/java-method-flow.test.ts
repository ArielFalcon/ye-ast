import { test } from "node:test";
import assert from "node:assert/strict";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { createJavaProject, describeFile, type TypeDecl } from "./java-symbols.ts";
import { fieldBindings } from "./java-members.ts";
import { invocationsOf } from "./java-invocations.ts";
import { JavaMethodFlow, javaCallsOf, type JavaCalls } from "./java-method-flow.ts";
import { stagedSelections, NO_PROOF, type CallSiteProof } from "./java-call-site-owner.ts";
import { librariesOf } from "./java-library.testing.ts";

/** The staged selections of the call named `member`, as plain data, over one in-memory source. */
async function staged(source: string, member: string, proof?: CallSiteProof): Promise<[string, boolean][]> {
  const parsed = (await createJavaParser()).parse({ path: "src/Controller.java", content: source });
  assert.ok(parsed.ok);
  try {
    const project = createJavaProject([describeFile("src/Controller.java", parsed.value.root)]);
    const call = project.types.flatMap(invocationsOf).find(({ node }) => (node.childForFieldName("name") ?? node.childForFieldName("type"))?.text === member);
    assert.ok(call !== undefined, `the source calls ${member}`);
    return stagedSelections(call, project, {
      fieldOf: (owner, name) => {
        const binding = fieldBindings(owner).get(name);
        return binding === undefined ? undefined : { binding, owner };
      },
    }, call.type, proof).map(({ method, proven }) => [`${method.owner.name}.${method.name}(${method.parameterTypes.join(",")})`, proven]);
  } finally {
    parsed.value.dispose();
  }
}

const CONTROLLER = (supertype: string) => `package app;
class Controller ${supertype} {
  private ClinicService service;
  void run() { service.findOwnerById(7); }
}
interface ClinicService { Owner findOwnerById(int id); }
class ClinicServiceImpl implements ClinicService { public Owner findOwnerById(int id) { return null; } }
class Owner {}`;

test("a receiver whose type the strict reading leaves unsettled keeps its lenient selection in the staging form", async () => {
  assert.deepEqual(await staged(CONTROLLER("extends OwnersApi"), "findOwnerById"), [["ClinicServiceImpl.findOwnerById(int)", false]], "the undeclared supertype may declare the name, so the strict reading is unsettled");
  assert.deepEqual(await staged(`${CONTROLLER("implements OwnersApi")}\ninterface OwnersApi {}`, "findOwnerById"), [["ClinicServiceImpl.findOwnerById(int)", true]], "a declared supertype settles the name and the closure proves the one body");
});

test("a settled argument drops an incompatible staged overload while keeping the dispatch unproven", async () => {
  const source = `package app;
class Controller {
  private Port port;
  void run() { port.find("7"); }
}
interface Port { Owner find(String id); Owner find(Long id); }
class Impl implements Port { public Owner find(String id) { return null; } public Owner find(Long id) { return null; } }
class Owner {}`;

  assert.deepEqual(await staged(source, "find"), [["Impl.find(String)", false]]);
});

test("the staged flow drops an inapplicable overload while retaining an unknown argument", async () => {
  const source = `class Service {
 void call(String x) {} void call(int x) {}
 void run(String value) { call(value); }
}`;
  assert.deepEqual((await staged(source, "call")).map(([name]) => name), ["Service.call(String)"]);
  assert.deepEqual((await staged(source.replace("call(value)", "call(unknown())"), "call")).map(([name]) => name), ["Service.call(String)", "Service.call(int)"]);
});

test("runtime overloads cannot replace the signature selected on the declared receiver", async () => {
  const source = `interface Port { void find(Object value); }
class Impl implements Port { public void find(Object value) {} public void find(String value) {} }
class Caller { void run(Port port) { port.find("7"); } }`;
  assert.deepEqual((await staged(source, "find")).map(([name]) => name), ["Impl.find(Object)"]);
  const base = source.replace("interface Port { void find(Object value); }", "abstract class Port { abstract void find(Object value); }")
    .replace("class Impl implements Port", "class Impl extends Port");
  assert.deepEqual((await staged(base, "find")).map(([name]) => name), ["Impl.find(Object)"]);
  const inherited = `abstract class Port { public void find(Object value) {} }
class Impl extends Port { public void find(String value) {} }
class Caller { void run(Port port) { port.find("7"); } }`;
  assert.deepEqual((await staged(inherited, "find")).map(([name]) => name), ["Port.find(Object)"]);
  const generic = `interface Port<T> { void find(T value); }
class Impl implements Port<Object> { public void find(Object value) {} public void find(String value) {} }
class Caller { void run(Port<Object> port) { port.find("7"); } }`;
  assert.deepEqual((await staged(generic, "find")).map(([name]) => name), ["Impl.find(Object)"]);
  const unresolvedInherited = `abstract class Port<T> { public void find(T value) {} }
class Impl extends Port<Object> { public void find(String value) {} }
class Caller { void run(Port<Object> port) { port.find("7"); } }`;
  assert.deepEqual((await staged(unresolvedInherited, "find")).map(([name]) => name), ["Port.find(T)"]);
});

test("the only body of the name is no candidate of a call that names another declaration", async () => {
  const selected = async (types: string, call: string, port = "Port") => (await staged(`${types}
class Order {} class Invoice {}
class Caller { void run(${port} port, Invoice invoice) { ${call}; } }`, "send")).map(([name]) => name);
  assert.deepEqual(await selected("interface Port { default void send(Invoice value) {} } class Impl implements Port { public void send(Order value) {} }", "port.send(invoice)"), [], "a default method the class overloads");
  assert.deepEqual(await selected("interface Port { static void send(Invoice value) {} } class Impl implements Port { public void send(Invoice value) {} }", "Port.send(invoice)"), [], "a static method takes part in no override");
  assert.deepEqual(await selected("interface Port<T> { default void send(T value) {} } class Base<T extends Order> { public void send(T value) {} } class Impl extends Base<Order> implements Port<Invoice> {}", "port.send(invoice)", "Port<Invoice>"), [], "one written type variable stands for two types");
});

test("a body a nearer class overrides through the type arguments its hierarchy states is no candidate, and one it may only overload stays", async () => {
  const selected = async (hierarchy: string) => (await staged(`${hierarchy}
class Order {} class Invoice {}
class Caller { void run(Impl impl) { impl.save(unknown()); } }`, "save")).map(([name]) => name);
  const base = "class Base<K, E> { public void save(E value) {} }";

  assert.deepEqual(await selected(`${base} class Impl extends Base<Long, Order> { public void save(Order value) {} }`), ["Impl.save(Order)"]);
  assert.deepEqual(await selected(`${base} class Mid<X, Id, Item> extends Base<Id, Item> {} class Impl extends Mid<Invoice, Long, Order> { public void save(Order value) {} }`), ["Impl.save(Order)"], "each clause renames the variables and moves them");
  assert.deepEqual(await selected(`${base} class Impl extends Base<Long, Order> { public void save(Invoice value) {} }`), ["Impl.save(Invoice)", "Base.save(E)"], "another type of the same arity is an overload");
  assert.deepEqual(await selected(`${base} class Impl extends Base { public void save(Order value) {} }`), ["Impl.save(Order)", "Base.save(E)"], "a raw supertype states no argument");
  assert.deepEqual(await selected(`${base} class Mid<T> extends Base<T, Order> {} class Impl extends Mid { public void save(Order value) {} }`), ["Impl.save(Order)", "Base.save(E)"], "the supertypes of a raw type are raw (JLS 4.8)");
  assert.deepEqual(await selected("class Base<E> { private void save(E value) {} } class Impl extends Base<Order> { public void save(Order value) {} }"), ["Impl.save(Order)", "Base.save(E)"], "a private method is never overridden");
});

test("an advice that may replace the selected body leaves the staging selection unproven", async () => {
  const source = (hooks: string) => `package app;
class Controller { private Port port; void run() { port.send("x"); } }
interface Port { void send(String s); }
class Sender implements Port { public void send(String s) {} }
${hooks}`;

  assert.deepEqual(await staged(source(""), "send"), [["Sender.send(String)", true]], "no advice, so the owner proves the body");
  assert.deepEqual(await staged(source('@Aspect class Hooks { @Around("execution(* app.Sender.send(..))") Object a() { return null; } }'), "send"), [["Sender.send(String)", false]], "the advice may replace the body");
  assert.deepEqual(await staged(source('@Aspect class Hooks { @AfterReturning("changes()") void a() {} }'), "send"), [["Sender.send(String)", true]], "an after advice leaves the body, even through a pointcut the subset cannot read");
});

test("independent dispatch edges retain linear leaf evaluations", async () => {
  const count = 12;
  const source = Array.from({ length: count }, (_, i) => `interface G${i} { void send(String p); }
    class A${i} implements G${i} { public void send(String p) { sink(p); } }
    class B${i} implements G${i} { public void send(String p) { sink(p); } }`).join("\n")
    + `class W { ${Array.from({ length: count }, (_, i) => `G${i} g${i};`).join(" ")}
    void all(String p) { ${Array.from({ length: count }, (_, i) => `g${i}.send(p);`).join(" ")} } }
    class D { W w; void load() { w.all("/x"); } }`;
  const parsed = (await createJavaParser()).parse({ path: "src/D.java", content: source });
  assert.ok(parsed.ok);
  try {
    const project = createJavaProject([describeFile("Probe.java", parsed.value.root)]);
    const flow = new JavaMethodFlow(project, { fieldOf: (owner, name) => { const binding = fieldBindings(owner).get(name); return binding === undefined ? undefined : { binding, owner }; } }, (invocation) => invocation.node.childForFieldName("name")?.text === "sink" ? { invocation } : undefined);
    const root = flow.invocations.find((call) => call.type.name === "D");
    assert.ok(root);
    const groups = flow.expand(root, { type: root.type, locals: root.locals, env: new Map() });
    assert.ok(groups);
    assert.equal(groups.flat().length, count * 2);
  } finally { parsed.value.dispose(); }
});

test("nested dispatch reuses the same forwarded binding context", async () => {
  const source = Array.from({ length: 12 }, (_, i) => `interface G${i} { void send(String p); }
    class A${i} implements G${i} { G${i+1} next; public void send(String p) { next.send(p); } }
    class B${i} implements G${i} { G${i+1} next; public void send(String p) { next.send(p); } }`).join("\n")
    + 'class G12 { void send(String p) { sink(p); } } class D { G0 g; void load() { g.send("/x"); } }';
  const parsed = (await createJavaParser()).parse({ path: "src/D.java", content: source });
  assert.ok(parsed.ok);
  try {
    const project = createJavaProject([describeFile("Probe.java", parsed.value.root)]);
    const flow = new JavaMethodFlow(project, { fieldOf: (owner, name) => { const binding = fieldBindings(owner).get(name); return binding === undefined ? undefined : { binding, owner }; } }, (invocation) => invocation.node.childForFieldName("name")?.text === "sink" ? { invocation } : undefined);
    const root = flow.invocations.find((call) => call.type.name === "D");
    assert.ok(root);
    assert.equal(flow.expand(root, { type: root.type, locals: root.locals, env: new Map() })?.flat().length, 1);
  } finally { parsed.value.dispose(); }
});

test("a reader takes a root call's methods from the shared reading of the calls only when it expands from the call's own type", async () => {
  const source = `class W { void all(String p) { sink(p); } }
    class D { W w; String u = w.all("/y"); void load() { w.all("/x"); } }`;
  const parsed = (await createJavaParser()).parse({ path: "src/D.java", content: source });
  assert.ok(parsed.ok);
  try {
    const project = createJavaProject([describeFile("Probe.java", parsed.value.root)]);
    const text = { fieldOf: (owner: TypeDecl, name: string) => { const binding = fieldBindings(owner).get(name); return binding === undefined ? undefined : { binding, owner }; } };
    const read = javaCallsOf(project, text);
    const [load, field] = ["/x", "/y"].map((path) => read.invocations.find((call) => call.type.name === "D" && call.node.text.includes(path)));
    assert.ok(load?.member !== undefined && field !== undefined && field.member === undefined);
    const edges = new Map([...read.edges].map(([member, written]) => [member, written.map((edge) => (edge.call === load ? { ...edge, selections: [] } : edge))]));
    const calls: JavaCalls = { invocations: read.invocations, edges };
    const flow = new JavaMethodFlow(project, text, (invocation) => invocation.node.childForFieldName("name")?.text === "sink" ? { invocation } : undefined, NO_PROOF, calls);
    const w = project.types.find((type) => type.name === "W");
    assert.ok(w);

    assert.equal(flow.expand(load, { type: load.type, locals: load.locals, env: new Map() }), undefined, "the shared reading selects nothing for the call, so nothing is reached");
    assert.equal(flow.expand(load, { type: load.type, receiver: w, locals: load.locals, env: new Map() })?.flat().length, 1, "another concrete type selects again");
    assert.equal(flow.expand(field, { type: field.type, locals: field.locals, env: new Map() })?.flat().length, 1, "a call outside a member has no shared selection and selects again");
  } finally { parsed.value.dispose(); }
});

test("the owner's proof reads the declared JDK's signatures as the dispatch port does, so a library function value no longer unproves the body (ADR-0044 decision 7)", async () => {
  const source = `package app;
import java.util.List;
class Controller { private Port port; void run() { port.send("x"); } }
interface Port { void send(String s); }
class Sender implements Port { public void send(String s) {} }
class Util { void each(List<String> items) { items.removeIf(x -> true); } }`;

  assert.deepEqual(await staged(source, "send"), [["Sender.send(String)", false]], "no JDK declared: the function value may implement the port");
  assert.deepEqual(await staged(source, "send", { ...NO_PROOF, libraries: librariesOf() }), [["Sender.send(String)", true]]);
});

test("a construction selects the written constructors its arguments may take, and none only where a constructor no source writes may take it", async () => {
  const selected = async (declaration: string) => (await staged(`${declaration}
class Caller { void run() { new Size(7); } }`, "Size")).map(([name]) => name);
  assert.deepEqual(await selected("record Size(int value) { Size(int[] parts) { this(parts.length); } }"), []);
  assert.deepEqual(await selected("class Size { Size(int value) {} }"), ["Size.Size(int)"]);
  assert.deepEqual(await selected("class Size { Size(int value) {} Size(int[] parts) {} }"), ["Size.Size(int)"]);
});
