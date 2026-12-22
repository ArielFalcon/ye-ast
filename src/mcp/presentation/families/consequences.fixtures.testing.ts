import type { Fact } from "../../../core/domain/shared/fact.ts";
import type { ConsequencesValue } from "../../../core/domain/contracts/consequence-fact.ts";

const base = { schema: "0.12.0", snapshot: { repo: "api", kind: "sha", sha: "a".repeat(40) }, producer: { name: "ye-ast", version: "1" }, inputs: { trust: "untrusted", scope: "s", declaredScope: { languages: [], frameworks: [], include: [], exclude: [] }, content: "c", config: "k", declaredConfig: {}, engines: {} }, evidence: [] };
const hypothesis = { method: "GET", path: "/pets", target: "response", property: "name", change: "nullable" };
export const consequencesFixture = { ...base, status: "partial", cuts: [{ kind: "section", at: ["change.derivation"], reason: "section-partial", reach: { kind: "anything" } }], value: {
  repositorySnapshots: [{ repo: "api", snapshot: base.snapshot }, { repo: "web", snapshot: { ...base.snapshot, repo: "web" } }],
  answers: [
    { hypothesis, oldContract: "present-and-non-null", status: "complete", findings: [
      { status: "complete", value: { repo: "web", link: { id: "l1", basis: "exact", call: { file: "src/client.ts", line: 3, symbol: "load" }, handler: { repo: "api", path: "src/Controller.java", line: 30, symbol: "show" } }, verdict: { kind: "incompatible", witness: "null", at: 1, failing: {}, capability: "member" }, operation: { steps: [{ kind: "member", name: "trim", optional: false }, { kind: "call", optional: true }], end: { kind: "compare", operator: "===", literal: "Rex" } }, path: "name.trim", changed: "name", chain: [{ step: "http-call", evidence: { repo: "web", path: "src/client.ts", line: 3 } }, { step: "subscribe", evidence: { repo: "web", path: "src/list.ts", line: 6, column: 5 } }] }, evidence: [{ repo: "web", path: "src/use.ts", line: 9 }] },
      { status: "complete", value: { repo: "web", link: { id: "l1", basis: "suffix", call: { file: "src/client.ts", line: 3, symbol: "load" }, handler: { repo: "api", path: "src/Controller.java", line: 30, symbol: "show" } }, verdict: { kind: "admits", guards: [{ kind: "optional-chain", covers: [], evidence: { path: "src/safe.ts", line: 21 }, test: { kind: "truthy" }, holds: true }] }, operation: { steps: [], end: { kind: "consume", as: "shown", detail: "date" } }, path: "name", changed: "name", chain: [{ step: "resolver-input", evidence: { repo: "web", path: "src/routes.ts", line: 14 } }] }, evidence: [{ repo: "web", path: "src/safe.ts", line: 22 }, { repo: "web", path: "src/safe.ts", line: 21 }] },
      { status: "unknown", reason: "source-unreadable", evidence: [{ repo: "web", path: "src/broken.ts", line: 15 }] },
    ] },
    { hypothesis: { ...hypothesis, method: "POST", target: "request", change: "required" }, oldContract: "accepts-the-rejected", status: "complete", findings: [
      { status: "complete", value: { repo: "web", link: { id: "l2", basis: "base-path", call: { file: "src/form.ts", line: 40, symbol: "send" }, handler: { repo: "api", path: "src/Controller.java", line: 50, symbol: "create" } }, verdict: { kind: "incompatible", witness: { value: "absent", at: { path: "src/draft.ts", line: 8 }, hops: [{ step: "argument", evidence: { path: "src/draft.ts", line: 9 } }], conditions: [{ expression: "draft.isNew", holds: false, at: { path: "src/draft.ts", line: 7 } }] } }, path: "name", chain: [{ step: "http-call", evidence: { repo: "web", path: "src/form.ts", line: 40 } }, { step: "argument", evidence: { repo: "web", path: "src/draft.ts", line: 9 } }] }, evidence: [{ repo: "web", path: "src/form.ts", line: 40 }, { repo: "web", path: "src/draft.ts", line: 8 }] },
    ] },
    { hypothesis: { ...hypothesis, path: "/vets" }, oldContract: "present-and-non-null", status: "unknown", reason: "no-project", detail: "no repository serves GET /vets", findings: [] },
  ],
  change: { base: "main", head: "feature", snapshots: { base: "b".repeat(40), head: "c".repeat(40) }, derivation: { ...base, status: "partial", cuts: [{ kind: "deadline", at: ["src/Gone.java"], reason: "deadline", reach: { kind: "anything" } }], value: {
    differences: [{ rule: "response-property-became-nullable", level: "breaking", target: "response", operation: "GET /pets", property: "name", delta: "introduced-null", places: { head: { repo: "api", path: "openapi.yaml", line: 12 } } }],
    frontiers: [{ status: "unknown", reason: "unresolved", kind: "unserved-operation", operation: "GET /pets", evidence: [{ repo: "api", path: "openapi.yaml", line: 20 }] }],
  } } },
} } as unknown as Fact<ConsequencesValue>;
