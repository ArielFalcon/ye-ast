import { SCHEMA, type Fact, type FactBase } from "../../../core/domain/shared/fact.ts";
import type { WorkspaceImpactValue } from "../../../core/ports/workspace-impact-queries.port.ts";

const base: FactBase = { schema: SCHEMA, snapshot: { repo: "web", kind: "sha", sha: "a".repeat(40) }, producer: { name: "test", version: "1" }, inputs: { trust: "untrusted", scope: "s", declaredScope: { languages: [], frameworks: [], include: [], exclude: [] }, content: "c", config: "c", declaredConfig: {}, engines: {} }, evidence: [] };
const handler = { path: "src/Controller.java", line: 12, symbol: "show" };
const link = { id: "link-one", from: { repo: "web", file: "src/client.ts", line: 7, column: 3, symbol: "load" }, to: { repo: "api", kind: "http-route" as const, name: "GET /items", handler }, transport: "http" as const, basis: "exact" as const, confidence: 1 };
const call = { repo: "web", file: "src/client.ts", line: 7, column: 3, symbol: "load", transport: "http" as const, target: { status: "complete" as const, value: { method: "GET" as const, path: "/items" }, evidence: [{ path: "src/config.ts", line: 4 }] } };
export const workspaceImpactFixture: Fact<WorkspaceImpactValue> = {
  ...base, status: "partial", cuts: [{ kind: "section", reason: "section-partial", at: ["web", "api"], reach: { kind: "anything" } }],
  value: {
    workspace: { repos: ["web", "api"], gateways: [{ prefix: "/api", repo: "api", basis: "gateway-prefix" }], unmatchedGateways: [{ prefix: "/unused", repo: "missing" }], unserved: ["missing-service"], source: "request" },
    repositorySnapshots: [{ repo: "web", snapshot: base.snapshot }, { repo: "api", snapshot: { ...base.snapshot, repo: "api" } }], trigger: { repo: "web" },
    links: [{ link, direction: "upstream", reach: ["link-one"], operations: [{ change: "altered", method: "GET", path: "/items", document: "openapi.yaml", line: 10, parts: ["response"] }] }],
    sections: {
      web: { ...base, status: "partial", cuts: [{ kind: "depth", reason: "depth", at: ["src/client.ts::load"], limit: 2, reach: { kind: "anything" } }], value: {
        reads: [{ kind: "upstream", fact: { ...base, status: "unknown", reason: "index-unavailable" } }],
        callSites: [call], unmatched: [{ ...call, file: "src/missing.ts", line: 18, symbol: "missing" }], external: [{ ...call, file: "src/external.ts", line: 21, symbol: "outside" }],
        unresolved: [{ path: "src/unknown.ts", line: 23, column: 5, symbol: "unknown", transport: "http", reason: "unresolved", evidence: [{ path: "src/config.ts", line: 4 }], diagnostic: { cause: "destination-undecidable", source: "read" } }],
        inherited: [{ causePlace: { path: "src/wrapper.ts", line: 30 }, reason: "unresolved", transport: "http", diagnostic: { cause: "destination-undecidable", source: "read" }, callers: [{ path: "src/caller.ts", line: 33, symbol: "caller" }] }], unrelated: { unmatched: 2, external: 1, unresolved: 3 },
      } },
      api: { ...base, snapshot: { ...base.snapshot, repo: "api" }, status: "unknown", reason: "index-unavailable" },
    },
  },
};
