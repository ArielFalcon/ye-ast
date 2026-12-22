import type { EventTarget, UnresolvedCallSite } from "../core/domain/topology/call-site.ts";
import type { Link } from "../core/domain/topology/link.ts";
import { z } from "zod";
import type { Cut, Fact } from "../core/domain/shared/fact.ts";
import type { TraceEffect } from "../core/domain/trace/trace-fact.ts";
import type { Recovery } from "./recovery.ts";
import type { QueryFamily } from "../core/ports/evidence-composition.port.ts";
import type { Presentation } from "./presentation/model.ts";

export const responseModeSchema = z
  .enum(["summary", "details"])
  .default("summary")
  .describe("Presentation: summary=findings, details=evidence. The full result is answer.json in the folder the reply names. Coverage unchanged.");

export type ResponseMode = z.infer<typeof responseModeSchema>;
/** What a renderer produces: the two presentations a caller asks for, and the guide `answer.json` opens with. */
export type RenderDetail = ResponseMode | "full";
export type RenderContext = { tool: QueryFamily; recovery?: Recovery };
export interface ResponseRenderer<T> {
  /** The whole text of a mode, or the guide `answer.json` opens with. */
  (fact: Fact<T>, detail?: RenderDetail, context?: RenderContext): string;
  present(fact: Fact<T>): Presentation;
}

export function unresolvedLabel(site: Pick<UnresolvedCallSite, "reason" | "diagnostic">): string {
  const labels = { "source-not-read": "missing", "request-not-found": "read", "dispatch-disagreement": "conflict", recursive: "cycle", "destination-undecidable": "target" } as const;
  return site.reason === "source-unreadable" ? "parse" : site.diagnostic === undefined ? "unknown" : labels[site.diagnostic.cause];
}

export function dependencyDiagnosticText(dependency: NonNullable<Cut["dependency"]>): string {
  return `dependency ${dependency.name}: ${dependency.reason} (${dependency.candidates.join(", ")})`;
}

/** Where a message goes: its protocol, its destination and the exchange it is published to, when the code names one. */
export const messageText = ({ protocol, destination, exchange }: EventTarget): string => `${protocol} ${destination}${exchange === undefined ? "" : ` exchange ${exchange}`}`;

/** An effect as one phrase, with its operation, proven target and whether it runs later. */
export function effectText(effect: TraceEffect): string {
  const later = effect.deferred ? " (deferred)" : "";
  if (effect.kind === "data") return `data ${effect.access} ${effect.operation}${effect.target === undefined ? "" : ` ${effect.target.kind} ${effect.target.name}`}${later}`;
  if (effect.kind === "http") return `http ${effect.target.method} ${effect.target.path}${effect.target.base === undefined ? "" : ` base ${effect.target.base}`}${effect.authority === undefined ? "" : " base-url undecided"}${later}`;
  return `message ${messageText(effect.target)}${later}`;
}

/** The request an unresolved site writes: its method, stated path and URL expressions, never a proven destination. `stated` is the cause the row above it gives, which its expressions do not repeat. */
export function statedRequestText(site: Pick<UnresolvedCallSite, "stated" | "transport" | "symbol">, stated?: string): string {
  const expressions = site.stated?.expressions?.map((parts) => parts.map((part) => part.kind === "text" ? JSON.stringify(part.text) : part.kind === "runtime" ? part.encoded ? "encode(runtime)" : "runtime" : part.cause === stated ? "unknown" : `unknown(${part.cause})`).join(" + ")).join(" | ");
  return site.stated === undefined ? `${site.transport} ${site.symbol}` : `${site.stated.method}${site.stated.path === undefined ? "" : ` ${site.stated.path}`}${expressions === undefined ? "" : stated === undefined ? `; URL expression: ${expressions} (destination unresolved)` : ` ${expressions}`}`;
}

/** The segments a producer variable cannot parse: the link dispatches and fails there at run time. */
export function driftText(drift: Link["drift"]): string {
  return drift === undefined ? "" : `drift: ${drift.map(({ segment, parameter, type }) => `"${segment}" fills ${parameter} (${type})`).join("; ")}`;
}
