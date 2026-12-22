import assert from "node:assert/strict";
import { test } from "node:test";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import type { DispatchTargets } from "../../ports/import-origins.port.ts";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { withoutCause } from "./java-dispatch.testing.ts";
import { createJavaNameBindings } from "./java-name-bindings.adapter.ts";

const java = (name: string, content: string): SourceFile => ({ path: `src/main/java/shop/${name}.java`, content: `package shop;\n${content}\n` });

const FILES: Readonly<Record<string, SourceFile>> = {
  mapper: java("UserMapper", `import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
@Mapper public interface UserMapper {
  User find(@Param("id") String id);
  List<String> names(List<String> ids);
  void rename(User user);
  @Select("select count(*) from users") int count();
}`),
  user: java("User", `import java.util.List;
import lombok.Getter;
import lombok.NoArgsConstructor;
@Getter @NoArgsConstructor public class User {
  private String id;
  private List<String> tags;
  public User(String id) { this.id = id; }
  public void update(String id, String other) { this.id = id; }
}`),
  xml: { path: "src/main/resources/UserMapper.xml", content: `<mapper namespace="shop.UserMapper">
  <resultMap id="user" type="shop.User"><id column="id" property="id"/></resultMap>
  <select id="find" resultMap="user">select * from users where id = #{id}</select>
  <select id="names" resultType="string">select name from users where id in <foreach collection="ids" item="id">#{id}</foreach></select>
  <update id="rename">update users <if test="user.id != null">set id = #{user.id}</if></update>
</mapper>` },
};

const SUPPLIED = { kind: "supplied" } as const;
const GENERATED = { kind: "unknown", reason: "generated implementation" } as const;

/** What runs for a method of `UserMapper`, the fixture's files edited by `edits` (old text, new text) beside `added`. */
async function runs(method: string, edits: Partial<Record<keyof typeof FILES, readonly [string, string]>> = {}, ...added: readonly SourceFile[]): Promise<DispatchTargets> {
  const files = Object.entries(FILES).map(([name, file]) => {
    const [from, to] = edits[name] ?? ["", ""];
    assert.ok(file.content.includes(from), `${name} holds ${from}`);
    return { ...file, content: file.content.replace(from, to) };
  });
  const all = [...files, ...added];
  const mapper = files[0]!;
  const line = mapper.content.split("\n").findIndex((text) => text.includes(` ${method}(`)) + 1;
  const [targets] = await createJavaNameBindings(createJavaParser, all.filter(({ path }) => path.endsWith(".java")), all.map(({ path }) => path), undefined, undefined, all.filter(({ path }) => path.endsWith(".xml"))).dispatchTargets([{ file: mapper.path, line, name: method }]);
  return withoutCause(targets!);
}

test("a mapper method with one statement whose values run nothing of the repository is supplied by the framework", async () => {
  for (const method of ["find", "names", "rename", "count"]) assert.deepEqual(await runs(method), SUPPLIED, method);
  assert.deepEqual(await runs("names", { mapper: ["List<String> ids", "String[] ids"] }), SUPPLIED, "an array");
  const scanned = java("Config", '@org.mybatis.spring.annotation.MapperScan("shop") class Config {}');
  assert.deepEqual(await runs("find", { mapper: ["@Mapper public", "@org.springframework.stereotype.Repository public"] }, scanned), SUPPLIED, "a scanned mapper that carries a stereotype");
});

test("a mapper method no single statement of the snapshot decides stays generated", async () => {
  assert.deepEqual(await runs("find", { xml: ['id="find"', 'id="other"'] }), GENERATED, "no statement");
  assert.deepEqual(await runs("find", { xml: ['id="names"', 'id="find"'] }), GENERATED, "two statements");
  assert.deepEqual(await runs("find", { mapper: ["org.apache.ibatis.annotations.Mapper;", "other.Mapper;"] }), GENERATED, "a look-alike annotation");
  assert.deepEqual(await runs("find", { mapper: ["@Mapper public", "public"] }), { kind: "bodies", bodies: [] }, "an interface nothing declares a mapper, whatever namespace names it");
  assert.deepEqual(await runs("count", { mapper: ["@Select(", '@SelectProvider(type = Sql.class, method = "x") @Select('] }), GENERATED, "a second annotation the reader does not model");
});

test("a statement stays generated where the sources configure MyBatis in code, since an interceptor or a factory of theirs may run around it", async () => {
  const interceptor = java("Audit", "@org.apache.ibatis.plugin.Intercepts({}) class Audit implements org.apache.ibatis.plugin.Interceptor {}");
  assert.deepEqual(await runs("names", {}, interceptor), GENERATED);
  const customizer = java("Config", "import org.mybatis.spring.boot.autoconfigure.ConfigurationCustomizer;\nclass Config { ConfigurationCustomizer c() { return x -> x.addInterceptor(i -> i.proceed()); } }");
  assert.deepEqual(await runs("names", {}, customizer), GENERATED);
  assert.deepEqual(await runs("names", {}, { ...interceptor, path: "src/test/java/shop/Audit.java" }), SUPPLIED, "a test's interceptor runs in no main statement");
});

test("a type handler of the repository keeps the statements whose values it may handle, and leaves the others", async () => {
  const handler = (type: string, annotation = "") => java("Handler", `import org.apache.ibatis.type.BaseTypeHandler;\nimport org.apache.ibatis.type.MappedTypes;\nimport org.joda.time.DateTime;\n${annotation} class Handler extends BaseTypeHandler<${type}> {}`);
  assert.deepEqual(await runs("names", {}, handler("DateTime")), SUPPLIED, "no value of the type");
  assert.deepEqual(await runs("names", {}, handler("String", "@MappedTypes(DateTime.class)")), SUPPLIED, "the types it lists, not its argument");
  assert.deepEqual(await runs("names", {}, handler("String")), GENERATED, "its type argument");
  assert.deepEqual(await runs("names", {}, handler("DateTime", "@MappedTypes({DateTime.class, String.class})")), GENERATED, "one of its mapped types");
  assert.deepEqual(await runs("count", {}, handler("Integer")), GENERATED, "the box of a primitive");
  for (const open of ["Object", "Missing"]) assert.deepEqual(await runs("names", {}, handler(open)), GENERATED, `${open} settles no value apart`);
  assert.deepEqual(await runs("find", {}, handler("User")), GENERATED, "a repository type of the statement");
  assert.deepEqual(await runs("find", { user: ["String id;", "org.joda.time.DateTime id;"] }, handler("DateTime")), GENERATED, "the type of a field a result fills");
});

test("a repository class the statement reads or fills keeps it generated where MyBatis may run a member the sources write", async () => {
  const members = (added: string) => ({ user: ["  private String id;", `  private String id;\n  ${added}`] as const });
  for (const [member, why] of [
    ["public String getId() { return id; }", "a getter"],
    ["public void setId(String id) { this.id = id; }", "a setter"],
    ["private String token = Tokens.next();", "a field initializer that calls"],
    ["{ Tokens.next(); }", "an instance initializer"],
    ["private Runnable hook;", "a field of a type whose values are not known"],
  ] as const) assert.deepEqual(await runs("rename", members(member)), GENERATED, why);
  assert.deepEqual(await runs("names", members("public String getId() { return id; }")), SUPPLIED, "a class the statement does not hold");
  assert.deepEqual(await runs("find", { user: ["@NoArgsConstructor ", ""] }), GENERATED, "only a written constructor");
  const renaming = { mapper: ["rename(User user)", "rename(Extra user)"] as const };
  assert.deepEqual(await runs("rename", renaming, java("Extra", "class Extra {}")), SUPPLIED);
  assert.deepEqual(await runs("rename", renaming, java("Extra", "class Extra extends org.lib.Base {}")), GENERATED, "a superclass the sources do not hold");
  assert.deepEqual(await runs("rename", renaming, java("Extra", "class Extra implements Missing {}")), GENERATED, "an interface the sources do not settle");
  for (const kind of ["enum Extra { ONE }", "record Extra(String id) {}"]) assert.deepEqual(await runs("rename", renaming, java("Extra", kind)), GENERATED, kind);
  assert.deepEqual(await runs("names", { mapper: ["List<String> ids", "List ids"] }), GENERATED, "a collection of unstated elements");
  const dated = { mapper: ["int count()", "java.util.Date count()"] as const };
  assert.deepEqual(await runs("count", dated), SUPPLIED);
  assert.deepEqual(await runs("count", dated, java("Stamp", "class Stamp extends java.util.Date {}")), GENERATED, "a platform value class the repository extends");
  assert.deepEqual(await runs("rename", {}, java("Admin", "class Admin extends User { public String getId() { return null; } }")), GENERATED, "a subclass that overrides the accessor");
  assert.deepEqual(await runs("rename", {}, java("Use", "class Use { User u = new User() { public String getId() { return null; } }; }")), GENERATED, "an anonymous one");
  assert.deepEqual(await runs("names", {}, java("Ids", "class Ids extends java.util.ArrayList<String> { public java.util.Iterator<String> iterator() { return null; } }")), GENERATED, "a collection of the repository");
  const inline = (body: string) => java("Use", `class Use { Object ids = new java.util.ArrayList<String>() { ${body} }; }`);
  assert.deepEqual(await runs("names", {}, inline("public int size() { return 0; }")), GENERATED, "an anonymous collection that writes a method");
  assert.deepEqual(await runs("names", {}, inline('{ add("a"); }')), SUPPLIED, "one that only fills itself");
});

test("a statement whose text may run more than it states stays generated", async () => {
  for (const [from, to, why] of [
    ["where id = #{id}", "where id = #{id,typeHandler=shop.Custom}", "a named type handler"],
    ['<id column="id" property="id"/>', '<association property="id" select="shop.OtherMapper.load"/>', "a nested statement, run now or lazily"],
    ['<id column="id" property="id"/>', '<constructor><arg column="id"/></constructor>', "a constructor the class writes"],
    ['resultMap="user"', 'resultMap="shop.Elsewhere.user"', "a result map no document declares"],
    ["select * from users", '<include refid="shop.Elsewhere.columns"/>', "a fragment no document declares"],
    ["where id = #{id}", '<if test="@shop.Tokens@valid(id)">where id = #{id}</if>', "a call in an expression"],
  ] as const) assert.deepEqual(await runs("find", { xml: [from, to] }), GENERATED, why);
});

test("a settled statement releases only the annotation: a second implementation, an advice and a function value keep their veto", async () => {
  assert.deepEqual(await runs("find", {}, java("Fake", "class Fake implements UserMapper { public User find(String id) { return null; } }")), GENERATED);
  assert.deepEqual(await runs("find", {}, java("Hooks", '@Aspect class Hooks { @Around("execution(* shop.UserMapper.find(..))") Object a() { return null; } }')), { kind: "unknown", reason: "aspect may replace the body" });
  const single = { mapper: ["  List<String> names(List<String> ids);\n  void rename(User user);\n  @Select(\"select count(*) from users\") int count();\n", ""] as const };
  assert.deepEqual(await runs("find", single), SUPPLIED);
  assert.deepEqual(await runs("find", single, java("Use", "class Use { void run() { var task = () -> 1; } }")), { kind: "unknown", reason: "dispatch not proven" });
});
