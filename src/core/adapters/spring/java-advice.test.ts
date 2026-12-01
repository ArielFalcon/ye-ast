import assert from "node:assert/strict";
import test from "node:test";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { withJavaSources } from "./java-project.ts";
import { createJavaProject } from "./java-symbols.ts";
import { readHierarchy } from "./java-dispatch-targets.ts";
import { createJavaAdvice, readAspects } from "./java-advice.ts";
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
  const [answer] = await createJavaAdvice(createJavaParser, files, files.map(({ path }) => path), undefined, {}, undefined, readHierarchy)([{ file: files[0]!.path, line: 4, name: "place" }]);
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
