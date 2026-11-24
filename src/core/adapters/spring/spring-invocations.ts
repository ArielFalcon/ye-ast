import type { FrameworkInvocations, Registration } from "../../ports/framework-invocations.port.ts";

const FILTER_MEMBERS = [
  { name: "doFilter", parameters: ["ServletRequest", "ServletResponse", "FilterChain"], defaulted: false },
  { name: "init", parameters: ["FilterConfig"], defaulted: true },
  { name: "destroy", parameters: [], defaulted: true },
];

const INTERCEPTOR_MEMBERS = [
  { name: "preHandle", parameters: ["HttpServletRequest", "HttpServletResponse", "Object"], defaulted: true },
  { name: "postHandle", parameters: ["HttpServletRequest", "HttpServletResponse", "Object", "ModelAndView"], defaulted: true },
  { name: "afterCompletion", parameters: ["HttpServletRequest", "HttpServletResponse", "Object", "Exception"], defaulted: true },
];

const MVC_CONFIGURER_MEMBERS = [
  { name: "configurePathMatch", parameters: ["PathMatchConfigurer"], defaulted: true },
  { name: "configureContentNegotiation", parameters: ["ContentNegotiationConfigurer"], defaulted: true },
  { name: "configureAsyncSupport", parameters: ["AsyncSupportConfigurer"], defaulted: true },
  { name: "configureDefaultServletHandling", parameters: ["DefaultServletHandlerConfigurer"], defaulted: true },
  { name: "addFormatters", parameters: ["FormatterRegistry"], defaulted: true },
  { name: "addInterceptors", parameters: ["InterceptorRegistry"], defaulted: true },
  { name: "addResourceHandlers", parameters: ["ResourceHandlerRegistry"], defaulted: true },
  { name: "addCorsMappings", parameters: ["CorsRegistry"], defaulted: true },
  { name: "addViewControllers", parameters: ["ViewControllerRegistry"], defaulted: true },
  { name: "configureViewResolvers", parameters: ["ViewResolverRegistry"], defaulted: true },
  { name: "addArgumentResolvers", parameters: ["List"], defaulted: true },
  { name: "addReturnValueHandlers", parameters: ["List"], defaulted: true },
  { name: "configureMessageConverters", parameters: ["List"], defaulted: true },
  { name: "extendMessageConverters", parameters: ["List"], defaulted: true },
  { name: "configureHandlerExceptionResolvers", parameters: ["List"], defaulted: true },
  { name: "extendHandlerExceptionResolvers", parameters: ["List"], defaulted: true },
  { name: "getValidator", parameters: [], defaulted: true },
  { name: "getMessageCodesResolver", parameters: [], defaulted: true },
];

export const SPRING_INVOCATIONS: FrameworkInvocations = {
  owns: [],
  rows: [
    { by: "supertype", type: "org.springframework.security.core.userdetails.UserDetailsService", members: [{ name: "loadUserByUsername", parameters: ["*"], defaulted: false }], registration: "scanned-bean" },
    { by: "supertype", type: "jakarta.validation.ConstraintValidator", members: [{ name: "isValid", parameters: ["*", "*"], defaulted: false }], registration: "none" },
    { by: "supertype", type: "javax.validation.ConstraintValidator", members: [{ name: "isValid", parameters: ["*", "*"], defaulted: false }], registration: "none" },
    { by: "annotation", type: "com.netflix.graphql.dgs.DgsData", invocation: "resolver", registration: { annotations: ["com.netflix.graphql.dgs.DgsComponent"] } },
    { by: "supertype", type: "jakarta.servlet.Filter", members: FILTER_MEMBERS, registration: "scanned-bean" },
    { by: "supertype", type: "javax.servlet.Filter", members: FILTER_MEMBERS, registration: "scanned-bean" },
    {
      by: "supertype",
      type: "org.springframework.web.filter.OncePerRequestFilter",
      members: [
        { name: "doFilterInternal", parameters: ["HttpServletRequest", "HttpServletResponse", "FilterChain"], defaulted: false },
        { name: "shouldNotFilter", parameters: ["HttpServletRequest"], defaulted: true },
      ],
      registration: "scanned-bean",
    },
    { by: "supertype", type: "org.springframework.web.servlet.HandlerInterceptor", members: INTERCEPTOR_MEMBERS, registration: "scanned-bean" },
    { by: "supertype", type: "org.springframework.web.servlet.handler.HandlerInterceptorAdapter", members: INTERCEPTOR_MEMBERS, registration: "scanned-bean" },
    {
      by: "supertype",
      type: "org.springframework.web.servlet.config.annotation.WebMvcConfigurer",
      members: MVC_CONFIGURER_MEMBERS,
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.web.method.support.HandlerMethodArgumentResolver",
      members: [
        { name: "supportsParameter", parameters: ["MethodParameter"], defaulted: false },
        { name: "resolveArgument", parameters: ["MethodParameter", "ModelAndViewContainer", "NativeWebRequest", "WebDataBinderFactory"], defaulted: false },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.security.web.AuthenticationEntryPoint",
      members: [{ name: "commence", parameters: ["HttpServletRequest", "HttpServletResponse", "AuthenticationException"], defaulted: false }],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.security.web.access.AccessDeniedHandler",
      members: [{ name: "handle", parameters: ["HttpServletRequest", "HttpServletResponse", "AccessDeniedException"], defaulted: false }],
      registration: "scanned-bean",
    },
    { by: "annotation", type: "org.springframework.web.bind.annotation.ExceptionHandler", invocation: "exception-handler", registration: { annotations: ["org.springframework.web.bind.annotation.RestController", "org.springframework.stereotype.Controller", "org.springframework.web.bind.annotation.ControllerAdvice", "org.springframework.web.bind.annotation.RestControllerAdvice"] } },
    ...["jakarta.annotation.PostConstruct", "javax.annotation.PostConstruct", "jakarta.annotation.PreDestroy", "javax.annotation.PreDestroy"].map((type) => ({ by: "annotation" as const, type, invocation: "lifecycle" as const, registration: "scanned-bean" as const })),
    { by: "annotation", type: "org.springframework.beans.factory.annotation.Autowired", invocation: "lifecycle", registration: "scanned-bean" },
    { by: "annotation", type: "org.springframework.context.annotation.Bean", invocation: "factory", registration: { annotations: ["org.springframework.context.annotation.Configuration", "org.springframework.stereotype.Component", "org.springframework.stereotype.Service", "org.springframework.stereotype.Repository", "org.springframework.stereotype.Controller", "org.springframework.web.bind.annotation.RestController", "org.springframework.boot.autoconfigure.SpringBootApplication", "org.springframework.boot.SpringBootConfiguration"] } },
  ],
};

/** Every annotation name the table reads: an annotation, aspect, advice or introduction row, and every registration annotation, sorted and unique. */
export function invocationAnnotationNames(invocations: FrameworkInvocations): readonly string[] {
  const names = invocations.rows.flatMap((row) => [
    ...(row.by === "annotation" || row.by === "aspect" || row.by === "advice" || row.by === "introduction" ? [row.type] : []),
    ...(row.by === "supertype" || row.by === "annotation" ? registrationNames(row.registration) : []),
  ]);
  return [...new Set(names)].sort();
}

function registrationNames(registration: Registration): readonly string[] {
  return typeof registration === "object" ? registration.annotations : [];
}
