import type { FrameworkInvocations, Registration } from "../../ports/framework-invocations.port.ts";

export const SPRING_INVOCATIONS: FrameworkInvocations = {
  owns: [],
  rows: [
    { by: "supertype", type: "org.springframework.security.core.userdetails.UserDetailsService", members: [{ name: "loadUserByUsername", parameters: ["*"], defaulted: false }], registration: "scanned-bean" },
    { by: "supertype", type: "jakarta.validation.ConstraintValidator", members: [{ name: "isValid", parameters: ["*", "*"], defaulted: false }], registration: "none" },
    { by: "supertype", type: "javax.validation.ConstraintValidator", members: [{ name: "isValid", parameters: ["*", "*"], defaulted: false }], registration: "none" },
    { by: "annotation", type: "com.netflix.graphql.dgs.DgsData", invocation: "resolver", registration: { annotations: ["com.netflix.graphql.dgs.DgsComponent"] } },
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
