import { test } from "node:test";
import assert from "node:assert/strict";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { createJavaNameBindings } from "./java-name-bindings.adapter.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { RootOrigin } from "../../domain/impact/edge-policy.ts";
import type { ResolvedNameSite } from "../../ports/import-origins.port.ts";

const USER: SourceFile = { path: "src/main/java/app/domain/User.java", content: "package app.domain;\n\npublic class User {}\n" };
const LOCAL_USER: SourceFile = { path: "src/main/java/app/service/User.java", content: "package app.service;\n\npublic class User {}\n" };
const LIMITS: SourceFile = { path: "src/main/java/app/other/Limits.java", content: "package app.other;\n\npublic class Limits {\n  public static int limit() { return 1; }\n}\n" };
const MORE: SourceFile = { path: "src/main/java/app/more/Limits.java", content: "package app.more;\n\npublic class Limits {}\n" };

function java(path: string, lines: readonly string[]): SourceFile {
  return { path, content: `${lines.join("\n")}\n` };
}

/** The site the graph writes at the `occurrence`-th `needle` of `source`: 1-based, on the needle's first character. */
function at(source: SourceFile, needle: string, kind: string, name: string, occurrence = 1): ResolvedNameSite {
  const lines = source.content.split("\n");
  let seen = 0;
  for (const [index, text] of lines.entries()) {
    for (let column = text.indexOf(needle); column >= 0; column = text.indexOf(needle, column + 1)) {
      if (++seen === occurrence) return { file: source.path, line: index + 1, column: column + 1, kind, name };
    }
  }
  throw new Error(`${needle} is not in ${source.path}`);
}

async function answerOf(sources: readonly SourceFile[], site: ResolvedNameSite): Promise<RootOrigin> {
  const [root] = await createJavaNameBindings(createJavaParser, sources).rootOrigins([site]);
  assert.ok(root !== undefined);
  return root;
}

/** Where the site is rooted, without what its place may name. */
async function rootOf(sources: readonly SourceFile[], site: ResolvedNameSite): Promise<RootOrigin> {
  const { names: _, ...root } = await answerOf(sources, site);
  return root;
}

const unknownAt = (site: ResolvedNameSite): RootOrigin => ({ status: "unknown", reason: "unresolved", evidence: [{ path: site.file, line: site.line }] });

test("a type name spelled with a platform package is rooted outside the repository, whatever the file imports by its simple name", async () => {
  const use = java("src/main/java/app/service/Accounts.java", ["package app.service;", "", "import app.domain.User;", "", "class Accounts {", "  org.springframework.security.core.userdetails.User build(User user) { return null; }", "}"]);
  const site = at(use, "User build", "references", "User");

  assert.deepEqual(await rootOf([USER, use], site), { status: "complete", value: { kind: "external", module: "org.springframework.security.core.userdetails" }, evidence: [{ path: use.path, line: site.line }] });
});

test("a type name a single import binds to a platform type is rooted outside the repository, and bare", async () => {
  const use = java("src/main/java/app/api/Accounts.java", ["package app.api;", "", "import org.springframework.security.core.userdetails.User;", "", "class Accounts {", "  User load() { return new User(); }", "}"]);
  const site = at(use, "new", "instantiates", "User");

  assert.deepEqual(await rootOf([USER, use], site), { status: "complete", value: { kind: "external", module: "org.springframework.security.core.userdetails" }, bare: true, evidence: [{ path: use.path, line: site.line }] });
});

test("a type name a single import binds to a type of the repository is rooted at its file, and bare", async () => {
  const use = java("src/main/java/app/api/Accounts.java", ["package app.api;", "", "import app.domain.User;", "", "class Accounts {", "  User load() { return null; }", "}"]);
  const site = at(use, "User load", "references", "User");

  assert.deepEqual(await rootOf([USER, use], site), { status: "complete", value: { kind: "repository", file: USER.path, declared: "app.domain.User" }, bare: true, evidence: [{ path: use.path, line: site.line }] });
});

test("a type of the file's own package wins over a type an on-demand import offers", async () => {
  const use = java("src/main/java/app/service/Accounts.java", ["package app.service;", "", "import app.domain.*;", "", "class Accounts {", "  User load() { return null; }", "}"]);
  const site = at(use, "User load", "references", "User");

  assert.deepEqual(await rootOf([USER, LOCAL_USER, use], site), { status: "complete", value: { kind: "repository", file: LOCAL_USER.path, declared: "app.service.User" }, bare: true, evidence: [{ path: use.path, line: site.line }] });
});

test("a member type of the enclosing class, a record included, is rooted at the file that declares it, by its containment path", async () => {
  const use = java("src/main/java/app/web/VisitResource.java", ["package app.web;", "", "class VisitResource {", "  Visits read() { return new Visits(); }", "", "  record Visits() {}", "}"]);
  const site = at(use, "Visits read", "references", "Visits");

  assert.deepEqual(await rootOf([use], site), { status: "complete", value: { kind: "repository", file: use.path, declared: "app.web.VisitResource.Visits" }, bare: true, evidence: [{ path: use.path, line: site.line }] });
});

test("a nested type that shadows an import of the same name proves nothing about the name", async () => {
  const use = java("src/main/java/app/api/Accounts.java", ["package app.api;", "", "import app.domain.User;", "", "class Accounts {", "  static class User {}", "  User load() { return null; }", "}"]);
  const site = at(use, "User load", "references", "User");

  assert.deepEqual(await rootOf([USER, use], site), unknownAt(site));
});

test("a simple type name inside a class with a supertype the snapshot does not declare proves nothing, since a platform supertype may declare a member type of the name", async () => {
  const use = java("src/main/java/app/api/Accounts.java", ["package app.api;", "", "import app.domain.User;", "", "class Accounts extends org.springframework.web.Base {", "  User load() { return null; }", "}"]);
  const site = at(use, "User load", "references", "User");

  assert.deepEqual(await rootOf([USER, use], site), unknownAt(site));
});

test("a name only on-demand imports offer is bound when exactly one repository package declares it, whatever other packages are imported", async () => {
  const both = java("src/main/java/app/api/Both.java", ["package app.api;", "", "import app.other.*;", "import app.more.*;", "", "class Both {", "  Limits limits;", "}"]);
  const external = java("src/main/java/app/api/External.java", ["package app.api;", "", "import app.other.*;", "import com.acme.*;", "", "class External {", "  Limits limits;", "}"]);
  const single = java("src/main/java/app/api/Single.java", ["package app.api;", "", "import app.other.*;", "", "class Single {", "  Limits limits;", "}"]);
  const none = java("src/main/java/app/api/None.java", ["package app.api;", "", "import com.acme.*;", "import org.springframework.web.bind.annotation.*;", "", "class None {", "  Limits limits;", "}"]);
  const sources = [LIMITS, MORE, both, external, single, none];

  assert.deepEqual(await rootOf(sources, at(both, "Limits", "references", "Limits")), unknownAt(at(both, "Limits", "references", "Limits")));
  assert.deepEqual((await rootOf(sources, at(external, "Limits", "references", "Limits"))).status, "complete");
  assert.deepEqual((await rootOf(sources, at(single, "Limits", "references", "Limits"))).status, "complete");
  assert.deepEqual(await rootOf(sources, at(none, "Limits", "references", "Limits")), unknownAt(at(none, "Limits", "references", "Limits")));
});

test("a call on a type name is rooted at that type and is not bare", async () => {
  const use = java("src/main/java/app/api/Meter.java", ["package app.api;", "", "import app.other.Limits;", "", "class Meter {", "  int a() { return Limits.limit(); }", "}"]);
  const site = at(use, "Limits.limit", "calls", "limit");

  assert.deepEqual(await rootOf([LIMITS, use], site), { status: "complete", value: { kind: "repository", file: LIMITS.path, declared: "app.other.Limits" }, evidence: [{ path: use.path, line: site.line }] });
});

test("a call whose receiver a variable of the same name as a type holds proves nothing about the type", async () => {
  const use = java("src/main/java/app/api/Meter.java", ["package app.api;", "", "import app.other.Limits;", "", "class Meter {", "  int a(Object Limits) { return Limits.limit(); }", "}"]);
  const site = at(use, "Limits.limit", "calls", "limit");

  assert.deepEqual(await rootOf([LIMITS, use], site), unknownAt(site));
  const pattern = java("src/main/java/app/api/Pattern.java", ["package app.api;", "", "import app.other.Limits;", "", "class Pattern {", "  int a(Object o) { return o instanceof Object Limits ? Limits.limit() : 0; }", "}"]);
  const patternSite = at(pattern, "Limits.limit", "calls", "limit");
  assert.deepEqual(await rootOf([LIMITS, pattern], patternSite), unknownAt(patternSite));
});

test("a variable of a type's name anywhere in the file, a field or a local of another method, or a field of a supertype in another file, obscures the type", async () => {
  const meter = (members: readonly string[], heritage = "") => java("src/main/java/app/api/Meter.java", ["package app.api;", "", "import app.other.Limits;", "", `class Meter${heritage} {`, "  int a() { return Limits.limit(); }", ...members, "}"]);
  const base = java("src/main/java/app/api/Base.java", ["package app.api;", "", "class Base {", "  protected Object Limits;", "}"]);
  for (const [sources, use] of [[[], meter(["  Object Limits;"])], [[], meter(["  void b() { Object Limits = null; }"])], [[base], meter([], " extends Base")]] as const) {
    const site = at(use, "Limits.limit", "calls", "limit");
    assert.deepEqual(await rootOf([LIMITS, ...sources, use], site), unknownAt(site), use.content);
  }
  const plain = meter([], " extends Base");
  const site = at(plain, "Limits.limit", "calls", "limit");
  const unrelated = { ...base, content: base.content.replace("Object Limits", "Object other") };
  assert.equal((await rootOf([LIMITS, unrelated, plain], site)).status, "complete");
});

test("a static import, which may import a member type of the name, proves nothing about a name it may bind", async () => {
  const sibling: SourceFile = { path: "src/main/java/app/api/Limits.java", content: "package app.api;\n\npublic class Limits {}\n" };
  const single = java("src/main/java/app/api/Single.java", ["package app.api;", "", "import static app.other.Holder.Limits;", "", "class Single {", "  Limits limits;", "}"]);
  const onDemand = java("src/main/java/app/api/OnDemand.java", ["package app.api;", "", "import app.other.*;", "import static app.more.Holder.*;", "", "class OnDemand {", "  Limits limits;", "}"]);
  const singleSite = at(single, "Limits limits", "references", "Limits");
  const onDemandSite = at(onDemand, "Limits limits", "references", "Limits");

  assert.deepEqual(await rootOf([LIMITS, sibling, single], singleSite), unknownAt(singleSite));
  assert.deepEqual(await rootOf([LIMITS, onDemand], onDemandSite), unknownAt(onDemandSite));
});

test("a name inside a local class, or an anonymous class of a type the sources do not declare, proves nothing", async () => {
  const anonymous = java("src/main/java/app/api/Meter.java", ["package app.api;", "", "import app.other.Limits;", "", "class Meter {", "  Object a() {", "    return new Object() {", "      Limits limits;", "    };", "  }", "}"]);
  const local = java("src/main/java/app/api/Gauge.java", ["package app.api;", "", "import app.other.Limits;", "", "class Gauge {", "  void a() {", "    class Reading {", "      Limits limits;", "    }", "  }", "}"]);
  const anonymousSite = at(anonymous, "Limits limits", "references", "Limits");
  const localSite = at(local, "Limits limits", "references", "Limits");

  assert.deepEqual(await rootOf([LIMITS, anonymous], anonymousSite), unknownAt(anonymousSite));
  assert.deepEqual(await rootOf([LIMITS, local], localSite), unknownAt(localSite));
});

test("a name inside an anonymous class of a repository type binds a type the body declares, then a member type the type it instantiates offers, then the scope around the instantiation", async () => {
  const probe = java("src/main/java/app/api/Probe.java", ["package app.api;", "", "public interface Probe {", "  class Reading {}", "}"]);
  const meter = java("src/main/java/app/api/Meter.java", [
    "package app.api;",
    "",
    "import app.other.Limits;",
    "",
    "class Meter {",
    "  Object a() {",
    "    return new Probe() {",
    "      Limits around;",
    "      Reading offered;",
    "    };",
    "  }",
    "  Object b() {",
    "    return new Probe() {",
    "      class Limits {}",
    "      Limits own;",
    "    };",
    "  }",
    "}",
  ]);
  const around = at(meter, "Limits around", "references", "Limits");
  const offered = at(meter, "Reading offered", "references", "Reading");
  const own = at(meter, "Limits own", "references", "Limits");

  assert.deepEqual(await rootOf([LIMITS, probe, meter], around), { status: "complete", value: { kind: "repository", file: LIMITS.path, declared: "app.other.Limits" }, bare: true, evidence: [{ path: meter.path, line: around.line }] });
  assert.deepEqual(await rootOf([LIMITS, probe, meter], offered), { status: "complete", value: { kind: "repository", file: probe.path, declared: "app.api.Probe.Reading" }, bare: true, evidence: [{ path: meter.path, line: offered.line }] });
  assert.deepEqual(await rootOf([LIMITS, probe, meter], own), unknownAt(own));
});

test("a class declared in an enclosing block before the use, or in an earlier group of its switch, shadows every other type of the name and proves nothing about it; one declared after does not", async () => {
  const base = java("src/main/java/app/shadow/Base.java", ["package app.shadow;", "", "public class Base {", "  static class User {}", "}"]);
  const derived = java("src/main/java/app/shadow/Derived.java", ["package app.shadow;", "", "class Derived extends Base {", "  Object load() {", "    class User {}", "    return new User();", "  }", "  Object later() {", "    Object made = new User();", "    class User {}", "    return made;", "  }", "  Object pick(int n) {", "    switch (n) {", "      case 1:", "        class User {}", "        break;", "      default:", "        return new User();", "    }", "    return null;", "  }", "}"]);
  const shadowed = at(derived, "new User", "instantiates", "User");
  const before = at(derived, "new User", "instantiates", "User", 2);
  const switched = at(derived, "new User", "instantiates", "User", 3);

  assert.deepEqual(await rootOf([base, derived], shadowed), unknownAt(shadowed));
  assert.deepEqual(await rootOf([base, derived], switched), unknownAt(switched));
  assert.deepEqual(await rootOf([base, derived], before), { status: "complete", value: { kind: "repository", file: base.path, declared: "app.shadow.Base.User" }, bare: true, evidence: [{ path: derived.path, line: before.line }] });
});

test("a member type of a superclass is in scope only where Java inherits it: never private, package-private only within its package", async () => {
  const base = java("src/main/java/app/base/Base.java", ["package app.base;", "", "public class Base {", "  private static class Hidden {}", "  static class Packaged {}", "  protected static class Shared {}", "}"]);
  const tops = ["Hidden", "Packaged", "Shared"].map((name) => java(`src/main/java/app/web/${name}.java`, ["package app.web;", "", `public class ${name} {}`]));
  const sibling = java("src/main/java/app/base/Hidden.java", ["package app.base;", "", "public class Hidden {}"]);
  const near = java("src/main/java/app/base/Near.java", ["package app.base;", "", "class Near extends Base {", "  Hidden hidden;", "  Packaged packaged;", "}"]);
  const far = java("src/main/java/app/web/Far.java", ["package app.web;", "", "import app.base.Base;", "", "class Far extends Base {", "  Hidden hidden;", "  Packaged packaged;", "  Shared shared;", "}"]);
  const sources = [base, ...tops, sibling, near, far];
  const declared = async (source: SourceFile, name: string): Promise<string | undefined> => {
    const root = await rootOf(sources, at(source, `${name} `, "references", name));
    return root.status === "complete" && root.value.kind === "repository" ? root.value.declared : undefined;
  };

  assert.equal(await declared(far, "Hidden"), "app.web.Hidden");
  assert.equal(await declared(far, "Packaged"), "app.web.Packaged");
  assert.equal(await declared(far, "Shared"), "app.base.Base.Shared");
  assert.equal(await declared(near, "Hidden"), "app.base.Hidden");
  assert.equal(await declared(near, "Packaged"), "app.base.Base.Packaged");
});

test("a site that spells another name, a bare call, or a file the parser rejects proves nothing", async () => {
  const use = java("src/main/java/app/api/Meter.java", ["package app.api;", "", "import app.other.Limits;", "", "class Meter {", "  int a() { return limit(); }", "  Limits b() { return null; }", "}"]);
  const broken = java("src/main/java/app/api/Broken.java", ["package app.api;", "import app.other.Limits;", "class {"]);
  const sites = [at(use, "limit()", "calls", "limit"), { ...at(use, "Limits b", "references", "Limits"), name: "Other" }, { file: broken.path, line: 2, column: 18, kind: "references", name: "Limits" }];

  assert.deepEqual((await createJavaNameBindings(createJavaParser, [LIMITS, use, broken]).rootOrigins(sites)).map(({ status }) => status), sites.map(() => "unknown"));
});

const ORDERS = java("src/main/java/app/service/Orders.java", [
  "package app.service;",
  "",
  "import java.util.List;",
  "import java.util.Map;",
  "import org.springframework.web.client.RestTemplate;",
  "import com.fasterxml.jackson.databind.ObjectMapper;",
  "import app.domain.User;",
  "",
  "class Orders<T> {",
  "  void run(List<String> items, RestTemplate rest, String label, Map.Entry<String, String> entry, ObjectMapper mapper, User user, T held, Generated made, Object any) {}",
  "}",
]);

/** The type `declaredTypes` answers for the annotation `needle` starts in the orders source, among the given sources. */
async function declaredIn(sources: readonly SourceFile[], needle: string, spelled = needle) {
  const { line, column } = at(ORDERS, needle, "references", spelled);
  const [type] = await createJavaNameBindings(createJavaParser, [ORDERS, USER, ...sources]).declaredTypes([{ file: ORDERS.path, line, column, spelled, owner: { name: "run", line: 1, endLine: 20 } }]);
  return type;
}

test("an annotation a single import names under a platform package is that package's type, by its name below the package", async () => {
  assert.deepEqual(await declaredIn([], "List<String> items", "List"), { kind: "package", module: "java.util", name: "List" });
  assert.deepEqual(await declaredIn([], "RestTemplate rest", "RestTemplate"), { kind: "package", module: "org.springframework.web.client", name: "RestTemplate" });
  assert.deepEqual(await declaredIn([], "Map.Entry", "Map"), { kind: "package", module: "java.util", name: "Map.Entry" });
});

test("an annotation the repository declares, a type variable, a type outside the platform packages or the resolver does not name, and Object are unknown", async () => {
  for (const [needle, spelled] of [["ObjectMapper mapper", "ObjectMapper"], ["User user", "User"], ["T held", "T"], ["Generated", "Generated"], ["Object any", "Object"], ["String label", "String"]] as const) {
    assert.deepEqual(await declaredIn([], needle, spelled), { kind: "unknown" }, needle);
  }
  const shadowing = { ...ORDERS, content: ORDERS.content.replace("class Orders<T> {", "class Orders<List> {") };
  const shadowed = at(shadowing, "List<String> items", "references", "List");
  const [variable] = await createJavaNameBindings(createJavaParser, [shadowing]).declaredTypes([{ file: shadowing.path, line: shadowed.line, column: shadowed.column, spelled: "List", owner: { name: "run", line: 1, endLine: 20 } }]);
  assert.deepEqual(variable, { kind: "unknown" });
  const wildcard = { ...ORDERS, content: ORDERS.content.replace("import java.util.List;", "import java.util.*;") };
  const { line, column } = at(wildcard, "List<String> items", "references", "List");
  const [type] = await createJavaNameBindings(createJavaParser, [wildcard]).declaredTypes([{ file: wildcard.path, line, column, spelled: "List", owner: { name: "run", line: 1, endLine: 20 } }]);
  assert.deepEqual(type, { kind: "unknown" });
});

test("heritage between repository types, the implicit supertypes of an enum, and a repository class named like a dynamic proxy API leave a platform annotation its type", async () => {
  const local = java("src/main/java/app/domain/Admin.java", ["package app.domain;", "", "public class Admin extends User implements Named {", "  public String name() { return Proxy.make().toString(); }", "}", "interface Named { String name(); }", "enum Level { LOW }", "class Proxy { static Proxy make() { return new Proxy(); } }"]);
  const caller = java("src/main/java/app/other/Caller.java", ["package app.other;", "", "class Caller { Object call() { return app.domain.Proxy.make(); } }"]);
  assert.deepEqual(await declaredIn([local, caller], "List<String> items", "List"), { kind: "package", module: "java.util", name: "List" });
});

test("an annotation is unknown when the repository may run its code behind a platform type: a platform or unresolved supertype, an anonymous class, a lambda, a method reference, an aspect, or a source that does not parse", async () => {
  for (const lines of [
    ["package app.domain;", "public class Fault extends RuntimeException {}"],
    ["package app.domain;", "public class Rows implements java.util.Iterator<String> { public boolean hasNext() { return false; } public String next() { return null; } }"],
    ["package app.domain;", "public class Made extends Generated {}"],
    ["package app.domain;", "class Run { Object task = new Thread() { public void run() {} }; }"],
    ["package app.domain;", "class Run { Runnable task = () -> {}; }"],
    ["package app.domain;", "class Run { java.util.function.Supplier<String> task = String::new; }"],
    ["package app.domain;", "@org.aspectj.lang.annotation.Aspect", "class Watch {}"],
    ["package app.domain;", "class Broken {"],
    ["package app.domain;", "import java.beans.EventHandler;", "class Run { Object make(Object owner) { return EventHandler.create(Runnable.class, owner, \"run\"); } }"],
    ["package app.domain;", "class Run { Object make(Object owner) { return java.beans.EventHandler.create(Runnable.class, owner, \"run\"); } }"],
    ["package app.domain;", "import java.lang.reflect.*;", "class Run { Object make() { return Proxy.newProxyInstance(null, new Class<?>[0], null); } }"],
    ["package app.domain;", "import java.lang.invoke.MethodHandleProxies;", "class Run { Object make() { return MethodHandleProxies.asInterfaceInstance(Runnable.class, null); } }"],
    ["package app.domain;", "class Run { Object make() throws Throwable { return java.lang.invoke.LambdaMetafactory.metafactory(null, null, null, null, null, null); } }"],
    ["package app.domain;", "class Run { Object make(Object owner) { return EventHandler.create(Runnable.class, owner, \"run\"); } }"],
  ]) {
    assert.deepEqual(await declaredIn([java("src/main/java/app/domain/Extra.java", lines)], "List<String> items", "List"), { kind: "unknown" }, lines.slice(1).join(" "));
  }
});

test("a source of a JVM language no extractor reads makes every Java annotation unknown", async () => {
  for (const path of ["src/main/kotlin/Repo.kt", "build.gradle.kts", "src/main/groovy/Repo.groovy", "src/main/scala/Repo.scala"]) {
    assert.deepEqual(await declaredIn([{ path, content: "class Repo\n" }], "List<String> items", "List"), { kind: "unknown" }, path);
  }
});

test("a call that reads a member past its platform root is marked past the root, and a call on the root itself is not", async () => {
  const use = java("src/main/java/app/service/Out.java", ["package app.service;", "", "import java.util.Collections;", "", "class Out {", "  void run() { System.out.println(\"x\"); Collections.emptyList(); Collections.EMPTY_LIST.size(); java.util.Collections.emptyList(); java.lang.System.out.println(\"y\"); }", "}"]);
  const system = { ...use, content: use.content.replace("import java.util.Collections;", "import java.util.Collections;\nimport java.lang.System;") };
  const sites = [at(system, "System.out.println", "calls", "println"), at(system, "Collections.emptyList", "calls", "emptyList"), at(system, "Collections.EMPTY_LIST", "calls", "size"), at(system, "java.util.Collections", "calls", "emptyList", 2), at(system, "java.lang.System", "calls", "println", 2)];
  const roots = await createJavaNameBindings(createJavaParser, [system]).rootOrigins(sites);
  assert.deepEqual(roots.map((root) => (root.status === "complete" ? [root.value, root.pastRoot ?? false] : root.status)), [
    [{ kind: "external", module: "java.lang" }, true],
    [{ kind: "external", module: "java.util" }, false],
    [{ kind: "external", module: "java.util" }, true],
    [{ kind: "external", module: "java.util" }, false],
    [{ kind: "external", module: "java.lang" }, true],
  ]);
});

test("a single import roots an outside construction and static call under an outside superclass", async () => {
  const use = java("src/main/java/app/Use.java", ["package app;", "import com.lib.Widget;", "class Use extends com.lib.Base {", " void run() { new Widget(); Widget.open(); }", "}"]);
  for (const site of [at(use, "new Widget", "instantiates", "Widget"), at(use, "Widget.open", "calls", "open")]) {
    const root = await rootOf([use], site);
    assert.deepEqual(root.status === "complete" ? root.value : root, { kind: "external", module: "com.lib" });
  }
});

test("a reference states what its place may name: a type or a package where a type is written, a method only where a method reference of its line names it, whatever its root", async () => {
  const use = java("src/main/java/app/api/Parcels.java", [
    "package app.api;",
    "",
    "class Parcels {",
    "  @Value(\"${mail.shipping}\") String key;",
    "  app.model.shipping.Parcel first(app.other.Limits limits) {",
    "    return pick(Parcels::shipping, Limits::new, java.util.ArrayList<String>::new);",
    "  }",
    "  Object é(Object ñ) { return app.model.shipping.Parcel::shipping; }",
    "}",
  ]);
  const names = async (needle: string, name: string, kind = "references") => (await answerOf([use, LIMITS], at(use, needle, kind, name))).names;

  assert.equal(await names("shipping.Parcel first", "shipping"), "type");
  assert.equal(await names("Limits limits", "Limits"), "type");
  assert.equal(await names("@Value", "shipping"), "no-method");
  assert.equal(await names("shipping, Limits", "shipping"), undefined);
  assert.equal(await names("Limits::new", "Limits"), undefined);
  assert.equal(await names("ArrayList<String>::new", "ArrayList"), undefined);
  assert.equal(await names("Object é", "shipping"), undefined);
  assert.equal(await names("pick(", "Parcel"), "no-method");
  assert.equal(await names("pick(", "pick", "calls"), undefined);
});
