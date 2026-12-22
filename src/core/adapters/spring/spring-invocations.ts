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
  owns: ["org.springframework.", "jakarta.servlet.", "javax.servlet."],
  rows: [
    { by: "aspect", type: "org.aspectj.lang.annotation.Aspect" },
    { by: "advice", type: "org.aspectj.lang.annotation.Around", runs: "around" },
    { by: "advice", type: "org.aspectj.lang.annotation.Before", runs: "before" },
    { by: "advice", type: "org.aspectj.lang.annotation.AfterReturning", runs: "after-returning" },
    { by: "advice", type: "org.aspectj.lang.annotation.AfterThrowing", runs: "after-throwing" },
    { by: "advice", type: "org.aspectj.lang.annotation.After", runs: "after" },
    { by: "pointcut", type: "org.aspectj.lang.annotation.Pointcut" },
    { by: "introduction", type: "org.aspectj.lang.annotation.DeclareParents" },
    { by: "introduction", type: "org.aspectj.lang.annotation.DeclareMixin" },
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
    {
      by: "supertype",
      type: "org.springframework.context.ApplicationListener",
      members: [
        { name: "onApplicationEvent", parameters: ["*"], defaulted: false },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "jakarta.servlet.ServletContextListener",
      members: [
        { name: "contextInitialized", parameters: ["ServletContextEvent"], defaulted: true },
        { name: "contextDestroyed", parameters: ["ServletContextEvent"], defaulted: true },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "javax.servlet.ServletContextListener",
      members: [
        { name: "contextInitialized", parameters: ["ServletContextEvent"], defaulted: true },
        { name: "contextDestroyed", parameters: ["ServletContextEvent"], defaulted: true },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.beans.factory.InitializingBean",
      members: [
        { name: "afterPropertiesSet", parameters: [], defaulted: false },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.security.config.annotation.web.configuration.WebSecurityConfigurerAdapter",
      members: [
        { name: "configure", parameters: ["HttpSecurity"], defaulted: true },
        { name: "configure", parameters: ["WebSecurity"], defaulted: true },
        { name: "configure", parameters: ["AuthenticationManagerBuilder"], defaulted: true },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "com.fasterxml.jackson.databind.JsonSerializer",
      members: [
        { name: "serialize", parameters: ["*", "JsonGenerator", "SerializerProvider"], defaulted: false },
      ],
      registration: {annotations: ["org.springframework.boot.jackson.JsonComponent"]},
    },
    {
      by: "supertype",
      type: "com.fasterxml.jackson.databind.ser.std.StdSerializer",
      members: [
        { name: "serialize", parameters: ["*", "JsonGenerator", "SerializerProvider"], defaulted: false },
      ],
      registration: {annotations: ["org.springframework.boot.jackson.JsonComponent"]},
    },
    {
      by: "supertype",
      type: "org.springframework.boot.web.servlet.support.SpringBootServletInitializer",
      members: [
        { name: "configure", parameters: ["SpringApplicationBuilder"], defaulted: true },
      ],
      registration: "none",
    },
    {
      by: "supertype",
      type: "org.springframework.scheduling.annotation.AsyncConfigurer",
      members: [
        { name: "getAsyncExecutor", parameters: [], defaulted: true },
        { name: "getAsyncUncaughtExceptionHandler", parameters: [], defaulted: true },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.boot.web.servlet.ServletContextInitializer",
      members: [
        { name: "onStartup", parameters: ["ServletContext"], defaulted: false },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.data.domain.Persistable",
      members: [
        { name: "getId", parameters: [], defaulted: false },
        { name: "isNew", parameters: [], defaulted: false },
      ],
      registration: "none",
    },
    {
      by: "supertype",
      type: "org.springframework.data.domain.AuditorAware",
      members: [
        { name: "getCurrentAuditor", parameters: [], defaulted: false },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.web.servlet.mvc.method.annotation.ResponseEntityExceptionHandler",
      members: [
        { name: "createProblemDetail", parameters: ["Exception", "HttpStatusCode", "String", "String", "Object[]", "WebRequest"], defaulted: true },
        { name: "createResponseEntity", parameters: ["Object", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleAsyncRequestNotUsableException", parameters: ["AsyncRequestNotUsableException", "WebRequest"], defaulted: true },
        { name: "handleAsyncRequestTimeoutException", parameters: ["AsyncRequestTimeoutException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleConversionNotSupported", parameters: ["ConversionNotSupportedException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleErrorResponseException", parameters: ["ErrorResponseException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleExceptionInternal", parameters: ["Exception", "Object", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleHandlerMethodValidationException", parameters: ["HandlerMethodValidationException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleHttpMediaTypeNotAcceptable", parameters: ["HttpMediaTypeNotAcceptableException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleHttpMediaTypeNotSupported", parameters: ["HttpMediaTypeNotSupportedException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleHttpMessageNotReadable", parameters: ["HttpMessageNotReadableException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleHttpMessageNotWritable", parameters: ["HttpMessageNotWritableException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleHttpRequestMethodNotSupported", parameters: ["HttpRequestMethodNotSupportedException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleMaxUploadSizeExceededException", parameters: ["MaxUploadSizeExceededException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleMethodArgumentNotValid", parameters: ["MethodArgumentNotValidException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleMethodValidationException", parameters: ["MethodValidationException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleMissingPathVariable", parameters: ["MissingPathVariableException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleMissingServletRequestParameter", parameters: ["MissingServletRequestParameterException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleMissingServletRequestPart", parameters: ["MissingServletRequestPartException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleNoHandlerFoundException", parameters: ["NoHandlerFoundException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleNoResourceFoundException", parameters: ["NoResourceFoundException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleServletRequestBindingException", parameters: ["ServletRequestBindingException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "handleTypeMismatch", parameters: ["TypeMismatchException", "HttpHeaders", "HttpStatusCode", "WebRequest"], defaulted: true },
        { name: "setMessageSource", parameters: ["MessageSource"], defaulted: true },
        { name: "handleAsyncRequestTimeoutException", parameters: ["AsyncRequestTimeoutException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleConversionNotSupported", parameters: ["ConversionNotSupportedException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleExceptionInternal", parameters: ["Exception", "Object", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleHttpMediaTypeNotAcceptable", parameters: ["HttpMediaTypeNotAcceptableException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleHttpMediaTypeNotSupported", parameters: ["HttpMediaTypeNotSupportedException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleHttpMessageNotReadable", parameters: ["HttpMessageNotReadableException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleHttpMessageNotWritable", parameters: ["HttpMessageNotWritableException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleHttpRequestMethodNotSupported", parameters: ["HttpRequestMethodNotSupportedException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleMethodArgumentNotValid", parameters: ["MethodArgumentNotValidException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleMissingPathVariable", parameters: ["MissingPathVariableException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleMissingServletRequestParameter", parameters: ["MissingServletRequestParameterException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleMissingServletRequestPart", parameters: ["MissingServletRequestPartException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleNoHandlerFoundException", parameters: ["NoHandlerFoundException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleServletRequestBindingException", parameters: ["ServletRequestBindingException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleTypeMismatch", parameters: ["TypeMismatchException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
        { name: "handleBindException", parameters: ["BindException", "HttpHeaders", "HttpStatus", "WebRequest"], defaulted: true },
      ],
      registration: {annotations: ["org.springframework.web.bind.annotation.ControllerAdvice", "org.springframework.web.bind.annotation.RestControllerAdvice"]},
    },
    {
      by: "supertype",
      type: "org.springframework.jdbc.core.RowMapper",
      members: [
        { name: "mapRow", parameters: ["ResultSet", "int"], defaulted: false },
      ],
      registration: "none",
    },
    {
      by: "supertype",
      type: "org.springframework.context.ApplicationContextAware",
      members: [
        { name: "setApplicationContext", parameters: ["ApplicationContext"], defaulted: false },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.security.web.authentication.SavedRequestAwareAuthenticationSuccessHandler",
      members: [
        { name: "onAuthenticationSuccess", parameters: ["HttpServletRequest", "HttpServletResponse", "Authentication"], defaulted: true },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.security.config.annotation.method.configuration.GlobalMethodSecurityConfiguration",
      members: [
        { name: "accessDecisionManager", parameters: [], defaulted: true },
        { name: "afterInvocationManager", parameters: [], defaulted: true },
        { name: "authenticationManager", parameters: [], defaulted: true },
        { name: "configure", parameters: ["AuthenticationManagerBuilder"], defaulted: true },
        { name: "createExpressionHandler", parameters: [], defaulted: true },
        { name: "customMethodSecurityMetadataSource", parameters: [], defaulted: true },
        { name: "methodSecurityInterceptor", parameters: ["MethodSecurityMetadataSource"], defaulted: true },
        { name: "runAsManager", parameters: [], defaulted: true },
        { name: "afterSingletonsInstantiated", parameters: [], defaulted: true },
        { name: "methodSecurityMetadataSource", parameters: [], defaulted: true },
        { name: "preInvocationAuthorizationAdvice", parameters: [], defaulted: true },
        { name: "setObjectPostProcessor", parameters: ["ObjectPostProcessor"], defaulted: true },
        { name: "setMethodSecurityExpressionHandler", parameters: ["List"], defaulted: true },
        { name: "setBeanFactory", parameters: ["BeanFactory"], defaulted: true },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.security.web.authentication.SimpleUrlAuthenticationSuccessHandler",
      members: [
        { name: "onAuthenticationSuccess", parameters: ["HttpServletRequest", "HttpServletResponse", "Authentication"], defaulted: true },
      ],
      registration: "scanned-bean",
    },
    {
      by: "supertype",
      type: "org.springframework.security.authentication.dao.DaoAuthenticationProvider",
      members: [
        { name: "authenticate", parameters: ["Authentication"], defaulted: true },
        { name: "supports", parameters: ["Class"], defaulted: true },
      ],
      registration: "scanned-bean",
    },
    ...["org.springframework.transaction.annotation.Transactional", "org.springframework.scheduling.annotation.Async", "org.springframework.cache.annotation.Cacheable", "org.springframework.cache.annotation.CachePut", "org.springframework.cache.annotation.CacheEvict", "org.springframework.cache.annotation.Caching", "org.springframework.security.access.prepost.PreFilter", "org.springframework.security.access.prepost.PostFilter", "org.springframework.validation.annotation.Validated", "org.springframework.retry.annotation.Retryable"].map((type) => ({ by: "annotation" as const, type, invocation: "intercepts-call" as const, registration: "none" as const })),
    ...["org.springframework.security.access.prepost.PreAuthorize", "org.springframework.security.access.prepost.PostAuthorize", "org.springframework.security.access.annotation.Secured", "jakarta.annotation.security.RolesAllowed", "jakarta.annotation.security.PermitAll", "jakarta.annotation.security.DenyAll", "javax.annotation.security.RolesAllowed", "javax.annotation.security.PermitAll", "javax.annotation.security.DenyAll"].map((type) => ({ by: "annotation" as const, type, invocation: "access-rule" as const, registration: "none" as const })),
    ...["org.springframework.lang.Nullable", "org.springframework.lang.NonNull", "org.springframework.data.annotation.Transient", "org.springframework.jmx.export.annotation.ManagedAttribute", "org.springframework.jmx.export.annotation.ManagedOperation"].map((type) => ({ by: "annotation" as const, type, invocation: "marker" as const, registration: "none" as const })),
    { by: "supertype", type: "org.springframework.security.core.userdetails.User", members: [], registration: "none" },
    { by: "supertype", type: "org.springframework.security.core.userdetails.UserDetails", members: [], registration: "none" },
    { by: "supertype", type: "javax.servlet.http.HttpServletRequestWrapper", members: [], registration: "none" },
  ],
};

/** Every annotation name the table reads: an annotation, aspect, advice, pointcut or introduction row, and every registration annotation, sorted and unique. */
export function invocationAnnotationNames(invocations: FrameworkInvocations): readonly string[] {
  const names = invocations.rows.flatMap((row) => [
    ...(row.by === "annotation" || row.by === "aspect" || row.by === "advice" || row.by === "pointcut" || row.by === "introduction" ? [row.type] : []),
    ...(row.by === "supertype" || row.by === "annotation" ? registrationNames(row.registration) : []),
  ]);
  return [...new Set(names)].sort();
}

function registrationNames(registration: Registration): readonly string[] {
  return typeof registration === "object" ? registration.annotations : [];
}
