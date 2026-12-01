import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Entrypoint } from "../../domain/entrypoints/entrypoint.ts";
import type { Finding } from "../../domain/shared/fact.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { createSpringRoutesExtractor } from "./spring-routes.adapter.ts";

/** The callbacks as `<contract name>@<handler symbol>:<line>`, in finding order. */
function callbacks(findings: readonly Finding<Entrypoint>[]): string[] {
  return findings.flatMap((finding) => (finding.status === "complete" && finding.value.kind === "callback" ? [`${finding.value.name}@${finding.value.handler.symbol}:${finding.value.handler.line}`] : []));
}

/** The unknown items that stand for a contract the reader cannot follow. */
type Item = Extract<Finding<Entrypoint>, { status: "unknown" }>;
function items(findings: readonly Finding<Entrypoint>[]): Item[] {
  return findings.filter((finding): finding is Item => finding.status === "unknown" && finding.subject?.candidate === "callback");
}

async function read(sources: readonly SourceFile[]): Promise<readonly Finding<Entrypoint>[]> {
  return (await createSpringRoutesExtractor(await createJavaParser()).extract(sources)).findings;
}

for (const name of ["security/bean-implements", "security/no-stereotype", "security/inherited-body", "security/wildcard-import", "security/same-simple-name", "validation/jakarta", "validation/javax", "validation/overloads", "security/lambda-bean", "validation/anonymous", "graphql"]) {
  test(`callback conformance: ${name}`, async () => {
    const dir = new URL(`./fixtures/callbacks/${name}/`, import.meta.url);
    const source = await readFile(new URL("Example.java", dir), "utf8");
    const expected = JSON.parse(await readFile(new URL("expected.json", dir), "utf8")) as unknown[];
    const parser = await createJavaParser();
    const findings = (await createSpringRoutesExtractor(parser).extract([{ path: "src/main/java/app/Example.java", content: source }])).findings;
    const actual = findings.map((f) => f.status === "unknown" ? { status: f.status, reason: f.reason } : f.value.kind === "callback" ? { status: f.status, kind: f.value.kind, name: f.value.name, symbol: f.value.handler.symbol, path: f.value.handler.path, line: f.value.handler.line } : f);
    if (name === "graphql") {
      assert.deepEqual(findings.filter((f) => f.status === "unknown").map((f) => f.evidence[0]?.line), [8, 10, 12, 14, 16]);
    }
    assert.deepEqual(actual, expected);
    if (name === "security/lambda-bean" || name === "validation/anonymous") {
      const via = name === "security/lambda-bean" ? "org.springframework.security.core.userdetails.UserDetailsService" : "jakarta.validation.ConstraintValidator";
      const unknowns = findings.filter((f) => f.status === "unknown" && f.evidence[0]?.via === via);
      const lines = name === "security/lambda-bean" ? [[10, 10], [11, 11]] : [[8, 10]];
      assert.deepEqual(unknowns.map((f) => f.evidence.map(({ line, endLine, via: contract }) => [line, endLine, contract])), lines.map(([line, endLine]) => [[line, endLine, via]]));
    }
    if (name === "security/inherited-body") assert.deepEqual(findings[0]?.evidence.map((e) => e.line), [5, 6]);
    if (name === "validation/overloads") assert.deepEqual(findings[0]?.evidence.map((e) => e.line), [3, 4, 5]);
    if (name === "security/wildcard-import") assert.ok(findings[0]?.evidence.some((e) => e.via === "org.springframework.security.core.userdetails.UserDetailsService"));
  });
}

test("a diamond of repository interfaces visits an inherited body once", async () => {
  const parser = await createJavaParser();
  const findings = (await createSpringRoutesExtractor(parser).extract([{ path: "src/main/java/app/Diamond.java", content: `package app;
import jakarta.validation.ConstraintValidator;
interface Base extends ConstraintValidator<Object,Object> { default boolean isValid(Object v, Object c) { return true; } }
interface Left extends Base {}
interface Right extends Base {}
class Validator implements Left, Right {}` }])).findings;
  assert.deepEqual(findings.flatMap((f) => f.status === "complete" && f.value.kind === "callback" ? [f.value.handler.symbol] : []), ["Base.isValid"]);
});

test("a missing external body is unknown and unrelated repository interfaces are not evidence", async () => {
  const parser = await createJavaParser();
  const findings = (await createSpringRoutesExtractor(parser).extract([{ path: "src/main/java/app/More.java", content: `package app;
import org.springframework.stereotype.Service;
import org.springframework.security.core.userdetails.UserDetailsService;
interface Other {}
@Service class Missing implements UserDetailsService {}
@Service class Users implements UserDetailsService,
    Other { public Object loadUserByUsername(String s) { return null; } }` }])).findings;
  const missing = findings.find((f) => f.status === "unknown");
  assert.equal(missing?.status === "unknown" && missing.reason, "no-extractor");
  assert.deepEqual(missing?.status === "unknown" && missing.subject, { candidate: "callback", symbol: "Missing", raisedBy: "org.springframework.security.core.userdetails.UserDetailsService" });
  const callback = findings.find((f) => f.status === "complete" && f.value.kind === "callback");
  assert.deepEqual(callback?.evidence.map((e) => e.line), [6]);
});

test("an unread superclass may override a local interface default, but a direct class body wins", async () => {
  const parser = await createJavaParser();
  const findings = (await createSpringRoutesExtractor(parser).extract([{ path: "src/main/java/app/External.java", content: `package app;
import jakarta.validation.ConstraintValidator;
interface Local extends ConstraintValidator<Object,Object> { default boolean isValid(Object v, Object c) { return true; } }
class Test extends external.Base implements Local {}
class Middle extends external.Base {}
class Deep extends Middle implements Local {}
class Own extends external.Base implements Local { public boolean isValid(Object v, Object c) { return true; } }` }])).findings;
  const unknown = findings.filter((f) => f.status === "unknown");
  assert.deepEqual(unknown.map((f) => [f.reason, f.evidence]), [
    ["no-extractor", [{ path: "src/main/java/app/External.java", line: 4, endLine: 4, via: "jakarta.validation.ConstraintValidator" }]],
    ["no-extractor", [{ path: "src/main/java/app/External.java", line: 6, endLine: 6, via: "jakarta.validation.ConstraintValidator" }]],
  ]);
  const complete = findings.filter((f) => f.status === "complete" && f.value.kind === "callback");
  assert.deepEqual(complete.map((f) => f.status === "complete" && f.value.kind === "callback" && [f.value.handler.path, f.value.handler.symbol, f.value.handler.line, f.evidence[0]?.line]), [["src/main/java/app/External.java", "Own.isValid", 7, 7]]);
});

test("a superclass body takes precedence over a nearer interface default", async () => {
  const parser = await createJavaParser();
  const findings = (await createSpringRoutesExtractor(parser).extract([{ path: "src/main/java/app/Precedence.java", content: `package app;
import jakarta.validation.ConstraintValidator;
interface Local extends ConstraintValidator<Object,Object> { default boolean isValid(Object v, Object c) { return true; } }
class Base { public boolean isValid(Object v, Object c) { return true; } }
class Middle extends Base {}
class Test extends Middle implements Local {}` }])).findings;
  assert.deepEqual(findings.flatMap((f) => f.status === "complete" && f.value.kind === "callback" ? [[f.value.handler.symbol, f.value.handler.line, f.evidence[0]?.line]] : []), [["Base.isValid", 4, 6]]);
});

test("competing interface bodies at the same level remain unresolved", async () => {
  const parser = await createJavaParser();
  const findings = (await createSpringRoutesExtractor(parser).extract([{ path: "src/main/java/app/Ambiguous.java", content: `package app;
import jakarta.validation.ConstraintValidator;
interface A extends ConstraintValidator<Object,Object> { default boolean isValid(Object v, Object c) { return true; } }
interface B extends ConstraintValidator<Object,Object> { default boolean isValid(Object v, Object c) { return false; } }
class Test implements A, B {}` }])).findings;
  assert.deepEqual(findings.map((f) => f.status === "unknown" ? [f.reason, ...f.evidence.map((e) => e.line)] : f.status), [["unresolved", 5, 3, 4]]);
});

test("function values require the framework annotation and contract identities", async () => {
  const parser = await createJavaParser();
  const sources = [
    { path: "app/Other.java", content: `package app;
import org.springframework.security.core.userdetails.UserDetailsService;
@interface Bean {}
class Config { @Bean UserDetailsService fake() { return name -> null; } UserDetailsService ordinary() { return name -> null; } }` },
    { path: "app/Shadow.java", content: `package app;
import org.springframework.context.annotation.Bean;
interface UserDetailsService {}
class Shadow { @Bean UserDetailsService fake() { return name -> null; } }` },
  ];
  const findings = (await createSpringRoutesExtractor(parser).extract(sources)).findings;
  assert.deepEqual(findings.filter((finding) => finding.status !== "unknown" || finding.subject?.raisedBy !== "org.springframework.context.annotation.Bean"), []);
});

test("a contract member with a library body is an entrypoint only where the repository declares it", async () => {
  const findings = await read([
    {
      path: "src/main/java/app/Audit.java",
      content: `package app;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.HandlerInterceptor;
@Component class Audit implements HandlerInterceptor {
  public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) { return true; }
}`,
    },
  ]);

  assert.deepEqual(callbacks(findings), ["org.springframework.web.servlet.HandlerInterceptor.preHandle@Audit.preHandle:7"]);
  assert.deepEqual(items(findings), []);
});

test("a defaulted member is an item when an unread superclass may declare it", async () => {
  const findings = await read([
    {
      path: "src/main/java/app/Audit.java",
      content: `package app;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.HandlerInterceptor;
@Component class Audit extends lib.Base implements HandlerInterceptor {
  public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) { return true; }
}`,
    },
  ]);

  assert.deepEqual(callbacks(findings), ["org.springframework.web.servlet.HandlerInterceptor.preHandle@Audit.preHandle:7"]);
  assert.deepEqual(
    items(findings).map((item) => [item.reason, item.subject]),
    [["no-extractor", { candidate: "callback", symbol: "Audit", raisedBy: "org.springframework.web.servlet.HandlerInterceptor" }]],
  );
});

test("a member is matched by its documented parameter types", async () => {
  const findings = await read([
    {
      path: "src/main/java/app/Gate.java",
      content: `package app;
import jakarta.servlet.Filter;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletRequest;
import jakarta.servlet.ServletResponse;
import org.springframework.stereotype.Component;
@Component class Gate implements Filter {
  public void doFilter(ServletRequest request, ServletResponse response, FilterChain chain) {}
  public void doFilter(String a, String b, String c) {}
}`,
    },
  ]);

  assert.deepEqual(callbacks(findings), ["jakarta.servlet.Filter.doFilter@Gate.doFilter:8"]);
  assert.deepEqual(items(findings), []);
});

test("a contract implementation that is no bean is an item", async () => {
  const source = (annotation: string): SourceFile => ({
    path: "src/main/java/app/Entry.java",
    content: `package app;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.security.core.AuthenticationException;
import org.springframework.security.web.AuthenticationEntryPoint;
${annotation} class Entry implements AuthenticationEntryPoint {
  public void commence(HttpServletRequest request, HttpServletResponse response, AuthenticationException failure) {}
}`,
  });

  const unchecked = await read([source("")]);
  assert.deepEqual(callbacks(unchecked), []);
  assert.deepEqual(
    items(unchecked).map((item) => item.subject),
    [{ candidate: "callback", symbol: "Entry", raisedBy: "org.springframework.security.web.AuthenticationEntryPoint" }],
  );

  const checked = await read([source("@org.springframework.stereotype.Component")]);
  assert.deepEqual(callbacks(checked), ["org.springframework.security.web.AuthenticationEntryPoint.commence@Entry.commence:7"]);
  assert.deepEqual(items(checked), []);
});

test("a filter base's abstract member is the entrypoint and its defaulted member is not", async () => {
  const findings = await read([
    {
      path: "src/main/java/app/Jwt.java",
      content: `package app;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.servlet.FilterChain;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;
@Component class Jwt extends OncePerRequestFilter {
  protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain) {}
}`,
    },
  ]);

  assert.deepEqual(callbacks(findings), ["org.springframework.web.filter.OncePerRequestFilter.doFilterInternal@Jwt.doFilterInternal:8"]);
  assert.deepEqual(items(findings), []);
});

test("annotated methods the framework invokes are callbacks of their registered class", async () => {
  const findings = await read([
    {
      path: "src/main/java/app/Wiring.java",
      content: `package app;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.bind.annotation.ControllerAdvice;
import org.springframework.web.bind.annotation.ExceptionHandler;
@ControllerAdvice class Errors {
  @ExceptionHandler(IllegalStateException.class) String conflict() { return "conflict"; }
}
@Configuration class Wiring {
  @Bean Object clock() { return new Object(); }
  @PostConstruct void start() {}
  @PreDestroy void stop() {}
}
class Plain {
  @PostConstruct void start() {}
}`,
    },
  ]);

  assert.deepEqual(callbacks(findings), [
    "org.springframework.web.bind.annotation.ExceptionHandler@Errors.conflict:9",
    "org.springframework.context.annotation.Bean@Wiring.clock:12",
    "jakarta.annotation.PostConstruct@Wiring.start:13",
    "jakarta.annotation.PreDestroy@Wiring.stop:14",
  ]);
  assert.deepEqual(
    items(findings).map((item) => [item.reason, item.subject]),
    [["no-extractor", { candidate: "callback", symbol: "Plain", raisedBy: "jakarta.annotation.PostConstruct" }]],
  );
});

test("only autowired methods are initialization callbacks", async () => {
  const findings = await read([{path: "src/main/java/app/Inject.java", content: `package app;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;
@Component class Inject {
  @Autowired Object field;
  @Autowired Inject(Object dependency) {}
  @Autowired void configure(Object dependency) {}
}`}]);
  assert.deepEqual(callbacks(findings), ["org.springframework.beans.factory.annotation.Autowired@Inject.configure:7"]);
  assert.deepEqual(items(findings), []);
});

test("types that start on the same line are reported in source order", async () => {
  const parser = await createJavaParser();
  const findings = (await createSpringRoutesExtractor(parser).extract([{ path: "src/main/java/app/OneLine.java", content: `package app;
import org.springframework.security.core.userdetails.UserDetailsService;
class Base implements UserDetailsService {} class C extends Base {} class D extends Base {}` }])).findings;
  assert.deepEqual(findings.map((f) => f.status === "unknown" && f.subject !== undefined && "symbol" in f.subject ? f.subject.symbol : undefined), ["Base", "C", "D"]);
});

test("application lifecycle and security overloads are container callbacks", async () => {
  const findings = await read([{path: "src/main/java/app/Warmup.java", content: `package app;
import org.springframework.beans.factory.InitializingBean;
import org.springframework.context.ApplicationListener;
import org.springframework.stereotype.Component;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.configuration.WebSecurityConfigurerAdapter;
@Component class Warmup implements ApplicationListener<Object>, InitializingBean {
 public void onApplicationEvent(Object event) {}
 public void afterPropertiesSet() {}
}
@Configuration class Security extends WebSecurityConfigurerAdapter {
 protected void configure(HttpSecurity http) {}
 public void configure(WebSecurity web) {}
}`}]);
  assert.deepEqual(callbacks(findings).map((v) => v.split("@")[1]), ["Warmup.afterPropertiesSet:9", "Warmup.onApplicationEvent:8", "Security.configure:12", "Security.configure:13"]);
  assert.deepEqual(items(findings), []);
});

test("serializers require the container registration annotation", async () => {
  const findings = await read([{path: "src/main/java/app/Writers.java", content: `package app;
import com.fasterxml.jackson.databind.ser.std.StdSerializer;
import org.springframework.boot.jackson.JsonComponent;
@JsonComponent class Writer extends StdSerializer<Object> { public void serialize(Object v, JsonGenerator g, SerializerProvider p) {} }
class Loose extends StdSerializer<Object> { public void serialize(Object v, JsonGenerator g, SerializerProvider p) {} }`}]);
  assert.deepEqual(callbacks(findings).map((v) => v.split("@")[1]), ["Writer.serialize:4"]);
  assert.deepEqual(items(findings).map((f) => f.subject?.symbol), ["Loose"]);
});

for (const [contract, signature, registration] of [
  [
    "org.springframework.boot.web.servlet.support.SpringBootServletInitializer",
    "void configure(SpringApplicationBuilder builder)",
    "none"
  ],
  [
    "org.springframework.scheduling.annotation.AsyncConfigurer",
    "Object getAsyncExecutor()",
    "bean"
  ],
  [
    "org.springframework.boot.web.servlet.ServletContextInitializer",
    "void onStartup(ServletContext context)",
    "bean"
  ],
  [
    "org.springframework.data.domain.Persistable",
    "boolean isNew()",
    "none"
  ],
  [
    "org.springframework.data.domain.AuditorAware",
    "Object getCurrentAuditor()",
    "bean"
  ],
  [
    "org.springframework.web.servlet.mvc.method.annotation.ResponseEntityExceptionHandler",
    "Object handleExceptionInternal(Exception e, Object body, HttpHeaders headers, HttpStatus status, WebRequest request)",
    "advice"
  ],
  [
    "org.springframework.jdbc.core.RowMapper",
    "Object mapRow(ResultSet set, int index)",
    "none"
  ],
  [
    "org.springframework.context.ApplicationContextAware",
    "void setApplicationContext(ApplicationContext context)",
    "bean"
  ],
  [
    "org.springframework.security.web.authentication.SavedRequestAwareAuthenticationSuccessHandler",
    "void onAuthenticationSuccess(HttpServletRequest req, HttpServletResponse res, Authentication auth)",
    "bean"
  ],
  [
    "org.springframework.security.config.annotation.method.configuration.GlobalMethodSecurityConfiguration",
    "void configure(AuthenticationManagerBuilder builder)",
    "bean"
  ],
  [
    "org.springframework.security.web.authentication.SimpleUrlAuthenticationSuccessHandler",
    "void onAuthenticationSuccess(HttpServletRequest req, HttpServletResponse res, Authentication auth)",
    "bean"
  ],
  [
    "org.springframework.security.authentication.dao.DaoAuthenticationProvider",
    "Object authenticate(Authentication auth)",
    "bean"
  ]
] as const) {
  test(`a measured invocation contract reaches its repository body: ${contract}`, async () => {
    const annotation = registration === "bean" ? "@org.springframework.stereotype.Component" : registration === "advice" ? "@org.springframework.web.bind.annotation.ControllerAdvice" : "";
    const implementation = ["AsyncConfigurer", "ServletContextInitializer", "Persistable", "AuditorAware", "RowMapper", "ApplicationContextAware"].includes(contract.split(".").at(-1)!) ? "implements" : "extends";
    const body = signature.startsWith("void ") ? "" : signature.startsWith("boolean ") ? "return false;" : "return null;";
    const findings = await read([{ path: "src/main/java/app/Hook.java", content: `package app; ${annotation} class Hook ${implementation} ${contract} { public ${signature} { ${body} } public Object getId() { return null; } }` }]);
    assert.ok(findings.some((f) => f.status === "complete" && f.value.kind === "callback" && f.value.contract.type === contract && f.value.handler.symbol === `Hook.${signature.split("(")[0]?.split(" ").at(-1)}`));
  });
}

test("unexplained owned contracts are items without claiming callback identity", async () => {
  const findings = await read([{ path: "src/main/java/app/Hooks.java", content: `package app;
import org.springframework.core.Ordered;
import org.springframework.messaging.handler.annotation.MessageMapping;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
@Component class Ranked implements Ordered {
  @Override public int getOrder() { return 1; }
}
class Value implements Ordered { public int getOrder() { return 1; } }
@Component class Chat {
  @MessageMapping("/chat") void chat() {}
  @Transactional void save() {}
}
@RestController class Web { @GetMapping("/a") @MessageMapping("/a") void both() {} }
interface Local { int getOrder(); }
class LocalOverride implements Local, Ordered { @Override public int getOrder() { return 1; } }
class Written implements Ordered { @Override public int getOrder() { return 1; } }` }]);
  assert.deepEqual(findings.flatMap((f) => f.status === "unknown" && f.subject?.candidate === undefined ? [[f.subject?.symbol, f.subject?.raisedBy]] : []), [
    ["Ranked", "org.springframework.core.Ordered"],
    ["Chat.chat", "org.springframework.messaging.handler.annotation.MessageMapping"],
    ["Written", "org.springframework.core.Ordered"],
  ]);
  const ranked = findings.find((finding) => finding.status === "unknown" && finding.subject?.symbol === "Ranked");
  assert.deepEqual(ranked?.evidence.map((place) => place.line), [8, 9]);
});
