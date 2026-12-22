<div align="center">

<img src="https://capsule-render.vercel.app/api?type=waving&height=180&color=0:111111,100:3a3a3a&text=ye-AST&fontColor=ffffff&fontSize=64&fontAlignY=38&desc=Your%20agent%27s%20IDE&descAlignY=60&descSize=16" alt="ye-ast" width="100%" />

<i>"What breaks if I rename this?" · "Which screen uses this?" · "Is this file really dead?" · "What does my branch touch?"</i>

[![npm](https://img.shields.io/npm/v/ye-ast-mcp?style=flat-square&color=111111&logo=npm)](https://www.npmjs.com/package/ye-ast-mcp)
[![license](https://img.shields.io/badge/license-Apache--2.0-111111?style=flat-square)](LICENSE)
[![node](https://img.shields.io/node/v/ye-ast-mcp?style=flat-square&color=111111&logo=nodedotjs)](package.json)
[![MCP](https://img.shields.io/badge/MCP-stdio-111111?style=flat-square)](#3-register-the-mcp-server)

**[What is ye-AST](#what-is-ye-ast) · [Live explorer →](https://arielfalcon.github.io/ye-ast/) · [For AI agents →](#for-ai-agents-install-and-configure-ye-ast)**

</div>

---

## What is ye-AST

You work with an IDE: go to definition, find every reference, see who calls what. Your AI agent works with a handful of
files and a guess. It renames a function, says "done", and two days later a screen that reached it through a file the
agent never opened is broken.

ye-AST is your agent's IDE. Ask it:

- **What does my branch touch?** Everything downstream of the change, and the routes it adds, removes or alters.
- **Who calls this?** Every caller of a function or a line range, in the related repositories too, before a rename or a delete.
- **Which screen or endpoint ends up running this?** UI routes, HTTP endpoints, message listeners and scheduled jobs.
- **Is this file really dead?** Who imports it and who actually uses it.
- **What's in this file?** Its declarations, nested the way the code nests them.

Several questions fit in one call, and the answers come back joined.

Every answer points to the file and line it came from. When ye-AST can't see something, it says so and says where it
stopped: an empty list never means "nothing". No model runs inside; the answers come from your code and your git
history, so the same repository always gives the same answer. It runs nothing from your repository and, by default,
makes no network request. It speaks MCP, so Claude Code, OpenCode, Codex and any other client can use it.

```bash
npx ye-ast-mcp init --trust untrusted .   # paste the line it prints into your agent
```

TypeScript and Java today (Angular routes, Spring endpoints, OpenAPI contracts); anything else is reported as not covered, never as empty. It answers
structure, not intent: "what reaches this?", never "is this code good?". Version 0.x: solid answers, a surface that may (will) change.

**Markdown descriptions are boring.** [This is what you want to see](https://arielfalcon.github.io/ye-ast/).

---

<div align="center">

## For AI agents: install and configure ye-AST

<sub>Everything below is written for an agent. Humans are welcome, but it gets technical from here.</sub>

</div>

You are an agent asked to add ye-AST to a repository and use it. Follow the steps in order. Every command is exact and
every expected result is stated.

> [!IMPORTANT]
> **Do not skip step 2 and do not choose `trusted` for the user.** The trust mode is the user's decision.

```mermaid
flowchart TD
    S1["1 · Check Node and git"] --> S2{"2 · Trust mode<br/>stated by the user?"}
    S2 -->|"no / unsure"| U["init --trust untrusted"]
    S2 -->|"user says trusted"| T["init --trust trusted"]
    U --> S3["3 · Register the MCP server"]
    T --> S3
    S3 --> S4["4 · Verify with ye-ast map"]
    S4 --> S5["5 · Use the tools"]
```

### Contents

1. [Check the preconditions](#1-check-the-preconditions)
2. [Declare the trust mode](#2-declare-the-trust-mode)
3. [Register the MCP server](#3-register-the-mcp-server)
4. [Verify before reporting success](#4-verify-before-reporting-success)
5. [Choose the tool](#5-choose-the-tool)
6. [Read the answer correctly](#6-read-the-answer-correctly)
7. [Failures and what they mean](#7-failures-and-what-they-mean)
8. [Rules you must respect](#8-rules-you-must-respect)
9. [CLI reference](#9-cli-reference)

### 1. Check the preconditions

```bash
node --version                  # must be v24.15.0 or newer
git --version                   # must be 2.44 or newer
git rev-parse --show-toplevel   # must print the repository root
```

| If | Then |
|---|---|
| Node is older than 24.15 | Stop and tell the user. The engine uses `node:sqlite` and refuses to run. |
| The directory is not a git repository | Stop. Every fact reads git history. |
| `git rev-parse` prints a different root than the path you were given | Use the printed root as `<repo>` in every step below. |

The npm package is `ye-ast-mcp`; the command it installs is `ye-ast`. Every step works without a global install
through `npx --yes ye-ast-mcp …`. With `npm install -g ye-ast-mcp`, replace `npx --yes ye-ast-mcp` with `ye-ast`.

### 2. Declare the trust mode

The two modes describe the **repository content**, not the machine, and are recorded **outside** the repository.
Nothing inside a repository can raise its own mode. With no declaration, the CLI and the MCP server run `untrusted`.

| Mode | What ye-AST does | Use when |
|---|---|---|
| `untrusted` (default) | Reads only a snapshot exported from git at a sha. No network request, no repository manifest, no repository `.gitignore`, no repository code, no symlinks. | Always, unless the user says otherwise. Every query against a committed revision works. |
| `trusted` | Also allows `live`: reads the working tree (uncommitted and untracked files included) from ye-AST's own mirror, and refreshes declared remotes with the user's git. | Only when the user explicitly says the repository content is trusted. |

Ask the user only if you cannot decide from context. Never infer consent from the fact that the repository is theirs.

```bash
npx --yes ye-ast-mcp init --trust untrusted /path/to/repo
```

Expected output, one item per line:

```text
trust: untrusted (recorded outside the repository)
local exclude: added .ye-ast/ .ye-ast-graph/
.ye-ast/README.md: written
.ye-ast/entrypoints.json: written
register the MCP server with Claude Code:
claude mcp add ye-ast -- npx --yes ye-ast-mcp mcp /path/to/repo
```

What `init` did:

- recorded the trust declaration in `$XDG_CONFIG_HOME/ye-ast/` (`~/.config/ye-ast/` by default);
- wrote the fixed layer under `.ye-ast/` (owned by `init`; never edit it by hand);
- added `.ye-ast/` and `.ye-ast-graph/` to `.git/info/exclude`, so nothing reaches the user's commits;
- printed the MCP registration for **this** machine. Use that last line in step 3.

To install several explicitly selected roots with one trust choice, name a launch root and each additional binding:

```bash
npx --yes ye-ast-mcp init --trust untrusted --repo web /path/to/web /path/to/api
```

The launch root is also selected; include `--repo api /path/to/api` to choose its ID explicitly. The first output line is a
JSON report for every selected root. When every installation and fixed layer succeeds, the second line is a JSON object
with `command` and `args` for the MCP host. No registration is emitted on an incomplete batch. A workspace manifest
applies only to the launch root and never selects additional trust targets. Each trust write is independent; a later
failure does not undo an earlier one. Review the report before retrying. A `not-attempted` target has not been
validated; if launch identity resolution stops early, an empty launch ID means its name has not yet been established.

### 3. Register the MCP server

A server has a launch root (the working directory when omitted) and may declare additional roots with repeatable
`--repo <id> <root>` pairs. For example, `ye-ast mcp /path/to/api --repo web /path/to/web` makes `web` available
as a tool's `repo` selector. Paths resolve against the launch working directory and must be Git worktree roots;
canonical duplicates must have the same ID, and different worktrees need distinct IDs. A declaration for the launch
root can override its default name. The host registration owns this catalog; availability grants neither trust nor
workspace membership. Only the launch root is warmed. Local evidence paths are relative to the selected root;
workspace evidence belongs to its recorded owner.

A registration may also declare the launch repository's installed dependencies with repeatable
`--node-modules [<at>=]<path>`: a `node_modules` directory your own install produced, standing for `<at>/node_modules`
in the repository (the root's without `<at>=`). `ye-ast init --node-modules ...` prints a registration that carries it.
ye-ast reads it as data, never runs it, checks it against the commit's lockfile, and uses it at a revision only, never on
the live tree. `callers`, `impact`, `importers`, an `outline` focus and `trace` then settle TypeScript calls by the type
checker (`via.derivation: "typed"`). A trace follows a typed call only to what a value of the receiver's type can run: the
one repository body that fits it, or the library's code when none does
([ADR-0172](docs/architecture/adr/0172-a-trace-asks-the-type-checker-what-a-call-can-run-and-a-declared-type-alone-proves-none-of-it.md));
each answer that used a declaration lists it in `inputs.buildOutputs` and says whether the lockfile verified it, and a
declaration it could not use is a `build-output` cut. Without one every answer is unchanged
([ADR-0037](docs/architecture/adr/0037-host-declared-build-outputs.md)).

A registration may also declare generated Java sources with repeatable `--java-sources <at>=<path>`, beside
`--node-modules`: `<path>` is the host directory a build wrote its Java sources to, and `<at>` the repository directory
those sources stand for (for example `target/generated-sources/openapi/src/main/java`). Both parts are required, since no
generator has a conventional directory. Declaring one is accepted and validated, but no answer reads it yet: the Java
reading that uses generated sources is a later change, so every answer is unchanged by it today
([ADR-0044](docs/architecture/adr/0044-one-implementation-closure-with-scoped-vetoes.md), decision 13).

A registration may also declare the JDK your own machine has with repeatable `--jdk [<at>=]<path>` (`trace`, `mcp` and
`init`; the other commands refuse it): `<path>` is a JDK home, whose `lib/ct.sym` and `release` are read as data and never
run, as the library signatures of the Java sources under `<at>` (the root without `<at>=`), at the JDK's own feature
release. It is allowed with `--live`. Each answer that used one lists it in `inputs.buildOutputs` as an unverified `jdk`
with the digest of `ct.sym`, and one it could not use (unreadable, without its release, or older than a release a build
file states as a literal) is a `build-output` cut. Nothing is shipped from a JDK, and no answer's steps or links change yet
([ADR-0063](docs/architecture/adr/0063-a-jdk-the-host-declares-is-the-library-signature-source.md)).

Every command, `serve`, `mcp` and `init` accept `--cache <dir>` once: the directory ye-ast keeps its index cache, its
derived facts (`derived-facts/`) and the MCP answer files (`answers/`) in, instead of `$XDG_CACHE_HOME/ye-ast`. It wins
over the environment, `init --cache ...` prints a registration that carries it, and a symbolic link, another account's
directory or one open to the group or others is refused as a usage error
([ADR-0077](docs/architecture/adr/0077-derived-facts-persist-by-content-in-ye-asts-own-store.md), decision 6).

<details open>
<summary><b>Claude Code</b></summary>

User scope (available in every session):

```bash
claude mcp add ye-ast -s user -- npx --yes ye-ast-mcp mcp /path/to/repo
```

Project scope (writes `.mcp.json`, shared with the team): replace `-s user` with `-s project`.

</details>

<details>
<summary><b>OpenCode</b></summary>

Merge into `opencode.json` (project) or the global config:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "ye-ast": {
      "type": "local",
      "command": ["npx", "-y", "ye-ast-mcp", "mcp", "/path/to/repo"],
      "enabled": true
    }
  }
}
```

</details>

<details>
<summary><b>Any other stdio MCP client</b></summary>

| Field | Value |
|---|---|
| transport | stdio |
| command | `npx` |
| arguments | `-y`, `ye-ast-mcp`, `mcp`, `/path/to/repo` |

</details>

<details>
<summary><b>More than one repository</b></summary>

One server can declare several repositories; every tool then takes `repo` to pick one:

```bash
claude mcp add ye-ast -s user -- npx --yes ye-ast-mcp mcp /path/to/api --repo web /path/to/web
```

Or register one server per repository, each with its own name and path:

```bash
claude mcp add ye-ast-api -s user -- npx --yes ye-ast-mcp mcp /path/to/api
claude mcp add ye-ast-web -s user -- npx --yes ye-ast-mcp mcp /path/to/web
```

Each declared repository still needs its own `ye-ast init --trust …` (or the batch form in step 2); declaring it in the
MCP registration grants no trust.

</details>

### 4. Verify before reporting success

Run the same query through the CLI. It is the same engine the MCP server uses:

```bash
npx --yes ye-ast-mcp map /path/to/repo
```

- [ ] Exit code is `0`.
- [ ] stdout is one JSON object with `schema`, `snapshot`, `producer`, `inputs`, `evidence`, `status` and `value`.
- [ ] `status` is `complete` or `partial`. Both are valid answers.
- [ ] `value.entrypoints` is an object, not `null`.
- [ ] If the client lists MCP tools, the ten read-only tools appear: `ye_ast_entrypoints`, `ye_ast_callers`,
      `ye_ast_importers`, `ye_ast_impact`, `ye_ast_outline`, `ye_ast_trace`, `ye_ast_workspace`, `ye_ast_decisions`,
      `ye_ast_contract_consequences` and `ye_ast_compose`. The client may need a restart to pick up a new server. The server also sends the client short
      instructions: when to call each tool and how to read an answer.

A non-zero exit code is a query problem, not a registration problem: read [step 7](#7-failures-and-what-they-mean).

### 5. Choose the tool

```mermaid
flowchart TD
    Q{"What are you about to do?"}
    Q -->|"Orient in an unfamiliar repo,<br/>find a route/listener/job/callback handler"| E["ye_ast_entrypoints"]
    Q -->|"Change, move or delete<br/>a symbol or line range"| C["ye_ast_callers"]
    Q -->|"Move, rename or delete a file,<br/>or change its exports"| I["ye_ast_importers"]
    Q -->|"Follow what a declaration executes<br/>before reading the flow file by file"| T["ye_ast_trace"]
    Q -->|"Report work done<br/>or open a pull request"| P["ye_ast_impact"]
    Q -->|"Change a response or request contract,<br/>or see what a contract diff breaks"| K["ye_ast_contract_consequences"]
    Q -->|"The work crosses repositories:<br/>who calls this from another clone"| W["ye_ast_workspace, then<br/>callers or impact with workspace"]
```

| Tool | Call it when | Key arguments |
|---|---|---|
| `ye_ast_entrypoints` | Find supported HTTP/UI routes, listeners, jobs and callbacks | `revision`, `live`, `scope`, `mode`, `select`, `page`, `expect` |
| `ye_ast_callers` | Find dependents and reached entrypoints for a declaration or line range | `targets`, `revision`, `live`, `scope`, `budget`, `workspace`, `offline`, `replay`, `mode`, `select`, `page`, `expect` |
| `ye_ast_importers` | Investigate file moves, renames and export changes; a requested file no entry of the revision holds is a fault that names the snapshot paths and the index is never opened | `files`, `revision`, `live`, `scope`, `mode`, `page` |
| `ye_ast_impact` | Investigate consequences of a diff | `base`, `head`, `live`, `changed`, `scope`, `budget`, `workspace`, `mode`, `select`, `page`, `expect` |
| `ye_ast_outline` | Find indexed and syntax declarations, spans and imports in selected files, members nested only under proven containers; or focus by a proven dotted path or line (no path is invented), each with what its body uses (declaration, package or global, with lines); a requested file no entry of the revision holds is a fault, never an empty listing | `files` or `focus`, `revision`, `live`, `scope`, `mode`, `page` |
| `ye_ast_trace` | Follow what declarations execute, in source order, with their HTTP, message and data effects; `answer.json` adds a reading plan of the spans to open; branches are not evaluated | `targets`, `revision`, `live`, `scope`, `budget` (`depth`, `expansions`), `workspace`, `offline`, `mode`, `page` |
| `ye_ast_workspace` | Discover outward names and candidate local repositories | `repos`, `gateways`, `revision`, `live`, `offline`, `scope`, `mode`, `page` |
| `ye_ast_decisions` | Find workspace configuration gaps and evidence-backed options | `repos`, `gateways`, `revision`, `live`, `offline`, `scope`, `mode`, `page` |
| `ye_ast_contract_consequences` | Before changing an HTTP response or request contract, or to see what a contract diff breaks: each consumer use or request producer with its verdict and code evidence, and every place the flow is lost as `unknown` | `hypotheses` (`{ method, path, target, property, change }`, `path` as the workspace links the route) or `base`/`head`, `revision`, `live` (hypotheses only), `scope`, `workspace`, `mode`, `page` |
| `ye_ast_compose` | Combine related queries into shared entities, relations and evidence with source provenance | `queries`, `mode`, `expect`, `deadlineMs` |

Nine query families answer one question each; `ye_ast_compose` runs several of them in one call and merges what they
share (see [Compose related queries](#compose-related-queries)).

How the arguments behave:

| Argument | Meaning |
|---|---|
| `repo` | Exact declared repository ID on any tool. Omit for the launch root. An unknown ID fails; it is never treated as a path. |
| `revision` / `head` | Any git revision. Default: `HEAD`. |
| `live` | Read the working tree instead of a revision. Requires the repository’s current `trusted` declaration. Omit `revision`/`head` when true. Local-only live queries also exclude `offline`; workspace queries may combine `live` and `offline`. |
| `workspace` | `{ repos: [{ path, id?, revision? } or { path, id?, live: true }], gateways?: [{ prefix, repo }] }` on `callers` and `impact` (also on `trace`, where it supplies the declared library sources, and on `contract_consequences`, where it names the repositories read with the selected one): other **local** clones whose call sites are joined to the routes and listeners the walk reaches. The answer adds the links (with their basis: `exact`, `gateway-prefix`, `route-overlap`, `base-path`, `suffix`, `event-destination`), each with its direction (`upstream` for what reaches the change, `downstream` for what a change sends onward) and the links crossed from the change (`reach`), followed to a fixpoint across repositories; what depends on those call sites in their own repository, the call sites no route takes that name no host, or name a declared service (`unmatched`: drift, or a service the workspace does not declare), the ones that name a host no route takes (`external`), and every call site whose target the code does not decide as a cut: one a run-time value could still route (`could-match`), and one several entrypoints take equally (`ambiguous`, with its `repos` and, for HTTP, its `routes`). A gateway prefix needs no declaration when the routes show it; `gateways` overrides it, and a declared gateway no call site names, or whose repository was not passed, is listed as matching nothing. Without `repos` the repositories and gateways the user persisted with `ye-ast init --workspace <file>` are used, and a repository that persists none answers about itself alone; the manifest holds the same object, its relative paths resolved against the installed repository. A repository the request does not name keeps the directory name of its path in every snapshot, so a linked worktree is passed with `id` set to the name of the clone that holds it when both must answer as one; the selected trigger uses its declared ID (the default launch name comes from its main worktree). Every answer says which of the two declared its repositories (`workspace.source`: `request`, `persisted` or `none`), so an answer about the bound repository alone is never read as a workspace with no impact. Each clone is read at its own snapshot under its own trust declaration; trusted persisted remotes may refresh unless `offline: true`. Each repository may choose a revision or live capture; a member cannot override the selected trigger. Without `workspace` the answer says nothing about other repositories. |
| `scope` | `{ include?: [globs], exclude?: [globs] }` over repository-relative paths; `exclude` wins. `include` selects the content the answer is about, and the configuration that interprets it (a `package.json`, a `tsconfig`, a build file, a Spring `application` file, an OpenAPI document) remains available under `include`; an explicit `exclude` can remove it. A path outside the scope is **not answered about**, so callers and entrypoints through it are not known; the answer names its scope under its status. When every `include` glob selects no held path, the query returns `unknown-scope-path`; if only some miss, the answer names them and counts the selected files. A stopped or unavailable listing cannot establish a miss. Workspace queries count paths per repository. Use it to keep one service or package apart, not to shorten an answer. |
| `changed` | On `impact`, globs over the changed paths the scope leaves: only the change's paths they select seed the walk. Callers outside that selection remain eligible within the declared scope, subject to recorded cuts; `changed` does not itself narrow consequence coverage. Use it on a large change to answer one area at a time. A glob that selects no changed path is an error, never an empty answer. A file the index could not read stays a cut even when the selection leaves it out: its blindness belongs to the whole walk. |
| `budget` | `{ depth?, hubFanIn?, expansions? }`, positive integers, no defaults. Limits traversal work, not response length. `depth` counts incoming dependency levels, not hops between services. A bound that stops a walk is reported as a cut, never as a silent truncation. |
| `mode` | `"summary"` (default) identifies findings and limits; `"details"` adds recorded explanatory evidence and locations; the full redacted public fact is `answer.json`, named by the `answer: answers/<tool>/<key>*/answer.json` line that ends every reply, relative to the answers cache root the server instructions name (queryable with `jq`; the file opens with a contextual guide; the absolute folder is in `_meta["ye-ast/answer-files"]`). Choose either mode directly. None changes coverage, traversal or snapshots. |

### Page a long answer

Every tool but `ye_ast_compose` accepts `page: { "limit": n }` alone: it pages the list that answers the question
(findings, impacted symbols, related files, declarations, steps, links, decisions or consequences), states
`rows <from>-<to> of <total>` and returns the cursor of the next page, to pass in `page.cursor` with the same request and
limit. The first page also prints the other sections of the answer; the next ones only count them. `answerBytes` bounds
a reply instead: rows are printed in the order of what was asked and the rest are counted.

### Select recorded evidence

`ye_ast_entrypoints`, `ye_ast_callers` and `ye_ast_impact` accept `select`, `page` and `expect`:

| Tool and scope | Selectable evidence |
|---|---|
| `entrypoints` | `entrypoint-evidence` by `findingIndex`; `cut-places` owned by the fact or entrypoints section |
| `callers`, local | `handler-origins`; fact-owned `cut-places` |
| `impact`, local | `handler-origins`, `module-origins`; fact-owned `cut-places` |
| `callers` or `impact`, workspace | Section-owned `handler-origins`, fact/section/read-owned `cut-places`, and `workspace-link-evidence` by link ID; `module-origins` is supported only by `impact` |

Coordinates are from the public result: handler path, symbol and line with a local or repository section owner;
module file and `base`/`head` side with its owner; a zero-based finding or cut index; or a link ID. Read owners
also include the zero-based read index. For example, after obtaining an available `recovery` from a callers result,
use its exact `query.name` and `query.arguments` and add these controls (the handler is a lookup example):

```json
{
  "select": { "kind": "handler-origins", "owner": { "kind": "local" },
    "handler": { "path": "src/controller.ts", "symbol": "Controller.run", "line": 12 } },
  "page": { "limit": 1 },
  "expect": "<recovery.resultIdentity>"
}
```

The example's controls are merged with the returned query arguments, including its pinned revision or live selector.
`select` needs a `page`, while `page` alone pages the primary list; `limit` is an explicit positive safe integer. There is no default page size
or byte cap. Pass the returned `nextCursor` in `page.cursor` with the same selection and limit. `expect` can also assert
an unselected query; when used with a cursor it must match its identity. Each page reexecutes the query and verifies
source identity before delivering selected data. A changed source fails rather than restarting pagination. Live replay
reads current state; no old live capture or final answer is retained.

A selected full response is a projection with context and page records; summary/details return projection receipts and
render those records in text. Full text guides the reader to the structured page while retaining source limits, page
continuation and the recovery recipe. Repeated presentation context may be shared across explicitly associated rows;
literal selector examples and each row's coordinates remain available. Source analysis and owner limits remain distinct from page availability: an available
zero-item page is not an unknown or unavailable source, which carries its actual reason and evidence. Selection does
not change analysis scope or traversal budgets. The public redaction boundary also applies to evidence and recipes;
internal source sidecars are not exposed.

Recovery metadata is delivered once, as the `recovery` field of `_meta["ye-ast/result"]` and of `answer.json`, in every mode, including selected pages. The text carries neither the recipe nor the result identity.

MCP text responses share status, scope, snapshot and recovery conventions across tools. Selected evidence keeps
each read's owner and uncertainty, with explicit snapshot/scope/configuration overrides.

Selected source text retains root context, read owners and analysis (including unknown reasons), and owner limits. Reads explicitly inherit matching snapshot, trust, declared scope and configuration; overrides are printed. Complete provenance catalogs remain in the `source` field of `_meta["ye-ast/result"]` and of the plain query's `answer.json`. A selection takes the coordinates a `details` row prints: the path, line and name of a handler or module, the number of an entrypoint or cut, the `linkId` of a link. The description of `select` gives the shape of each kind and one example.

`importers` lists each related path once per target and includes recorded relationship lines when available. Detailed rows retain its static, reexport, dynamic and type
import memberships, users and unresolved name matches; `answer.json` keeps the original lists and their order.
Users without a module category are additional users. Each related path is one row with every category it belongs to. An
import does not prove declaration usage, and a name match does not prove a dependency. Both modes list every related
path; `mode: "details"` adds the recorded lines.
Recorded `places` are distinct `(file, line)` pairs ordered by file then line; the field is absent when no line was recorded.

In `answer.json` (the full result the reply's answer files line names), the original overlapping `importers`, `users` and
`unresolvedNamers` arrays and all cuts remain; the reply text acknowledges the status and names the file. These presentation choices preserve coverage,
snapshots and completeness. For a committed read, pin `revision` to the returned SHA when requesting another
presentation. A live `head` and `stateId` identify working-tree content that cannot be pinned or retrieved by
`revision`; another live call may observe different content. Do not combine `live` with `revision`.

For `impact`, start with `{"base":"main"}` (replace the branch with the actual merge destination).
Use `{"base":"main","live":true,"changed":["src/api/**"]}` for trusted working-tree changes in one area,
retaining consumers elsewhere within scope. Use
`{"base":"main","changed":["src/api/**"],"workspace":{},"offline":true}` for committed cross-repository
analysis with eligible persisted workspace membership and no remote refresh. Omitting `workspace` is a local query;
`workspace: {}` enables persisted defaults and reports when none exist. `offline` has no effect on local queries.

To repeat the same committed question, set `head` to its recorded SHA and retain `base` and `changed`; for a workspace,
use the returned recovery recipe and echo its ordered snapshot vector. A live replay captures again and succeeds only if head and stateId still match; it cannot retrieve an old working tree. Workspace captures are not an atomic instant.

Impact text locates both the call site and destination handler of each cross-repository link. The numbered `reach`
references identify the recorded links crossed from the change, nearest first; they do not invent a path inside a
repository. A shared `via` heading applies to the declarations indented beneath it and retains their dependency
locations. Workspace cuts are grouped by their owning repository so identical relative paths in different clones
remain distinct. Impact/callers text names the declaration place of a reached UI route (`at <routes file>:<line>`).
Impact/callers detailed text shows one verified origin association per entrypoint, without ranking it or claiming a
complete call chain. Its symbol evidence covers the nearest recorded consequence depth and the reached handlers; other
symbols are counted, with a literal listing when shorter. An origin names the changed symbol, whose row has its place.
Cut details keep anchors and limits while counting repeated reference places. A row whose content another row states, and
background such as library dependencies, are counted by what they are in both modes, under the file or the row they
belong to. An unknown entrypoint is counted only when another row states its cause, and a changed file is always a row.
Use `answer.json` for exhaustive symbols, seeds, associations, reference places and names. Counted omissions concern
presentation, while `partial` and cuts describe missing analysis coverage. Related `outline`, `callers` or `importers`
queries do not filter the original impact fact.

A reply carries no instructions: how to call a tool is in its description and in the server instructions. A `next:` line
appears only for a cut or gap of that answer and names the argument, flag or tool that lifts it. The guide in
`answer.json` names the lists, matching fields and joins of the data present: entrypoint origin indexes belong to that
walk's seed array, workspace links join by link ID, and repository evidence stays in its owning section. Fault responses
retain their typed metadata and explain an applicable correction or the prerequisite to inspect before retrying.

Working rules:

- Use the tools when their recorded facts answer the question; they do not judge style, naming or syntax.
- When investigating a declaration before deletion, `ye_ast_callers` can identify its dependents. After deletion,
  `ye_ast_impact` can only report remaining recorded evidence.
- Name symbols as they are declared in the file: `placeOrder`, or `OrderService.placeOrder` for a member.
- To shorten an answer, use `mode`, not `scope`: a scope hides whatever lies outside it, routes included.
- On a change that touches many files, pass `changed` with the globs of the area you are answering about. Callers
  outside that selection remain eligible within `scope`, subject to recorded cuts; `changed` does not itself narrow
  consequence coverage.

### Compose related queries

`ye_ast_compose` takes `queries` (1 to 16, each `{ name, arguments }` of one of the nine families above), `mode`,
and optionally `expect` and `deadlineMs`:

```json
{
  "queries": [
    { "name": "ye_ast_entrypoints", "arguments": { "repo": "shop", "revision": "main" } },
    { "name": "ye_ast_outline", "arguments": { "repo": "shop", "revision": "main", "files": ["src/OrderController.java"] } }
  ],
  "mode": "details"
}
```

| Rule | Behavior |
|---|---|
| Arguments | Each `arguments` is exactly that tool's analysis arguments. `mode`, `select`, `page` and `expect` inside `arguments` are rejected. `entrypoints`, `callers` and `impact` queries may carry a sibling source `expect` (an `mcp-r1` identity). |
| Execution | Identical queries run once. Unique queries run one at a time in a fixed order (not the request order) under one deadline (`deadlineMs`, no default). Nothing is stored between calls. |
| Limits | At most 1,048,576 UTF-8 bytes of canonical JSON in the request. Beyond the limit: `composition-request-too-large`. |
| Not atomic | Each query captures its own snapshot; a batch is not one instant of the workspace. Dependent queries still need their coordinates first (no variables, no follow-up execution). For a stable investigation pin `revision`/`head` to a full SHA returned by an earlier query. |
| Faults | A fault in any source fails the whole composition (`composition-source-fault`, with the query's key, family and cause). Other kinds: `composition-conflicting-expectations`, `result-changed`, `replay-unavailable`, `deadline`, `aborted`, `internal-fault`. A `partial` or `unknown` fact is not a fault: its limits are kept. |

What the result contains:

- **Entities, relations and evidence are merged.** Identical entities and evidence are shared; every relation keeps the
  sources and categories that attest it. Different snapshots stay separate even when names and paths match.
- **Connections only where the reads agree.** A connection (`handler-declaration`, `change-dependent`,
  `reached-handler`, `linked-entrypoint`, `shared-file-import`, `used-import`, `shared-support`) joins reads only when
  their schema, producer, trust, engines, workspace and snapshot match. `shared-file-import` and `shared-support` only
  repeat an exact observation, so they also accept another version of the same producer. Otherwise the result carries
  a `coverage` issue (`context-mismatch`, `snapshot-difference`, `ambiguous-declaration`, `unresolved-endpoint`,
  `missing-provenance`, and similar) instead of a join. `linked-entrypoint` joins an admitted cross-repository link only with the one catalog
  entrypoint of its kind, handler and name.
- **`shares-evidence` is the same location, not causality.** A file import is not a symbol call (`used-import` joins an
  import only with a recorded dependence between declarations of its two files, never states an unused import, and does
  not prove the dependence goes through that import at runtime), reachability is not breakage, an outline supplies
  structure and no source text, and a link that calls a changed operation does not prove the changed data is read.
- **Absent is not empty.** Optional collection metadata separates an absent field from a present array with its recorded
  count; a present empty array is zero observations, not a positive finding.

How to read it by mode:

| `mode` | Returns |
|---|---|
| `summary`, `details` | Presentation text explaining findings, source states and every material limit, with a `composition-receipt` (version, mode, verification and the complete safe repeat queries) in `_meta["ye-ast/result"]` and `answer.json`. `S1` in the text names `requests[0]`, and so on. Each declaration and entrypoint is one row labelled `N1`, with what every source observes of it under that row; connections (`C1`) and relations (`L1`) name those labels. A relation or connection that rests on one source is counted in the status line, since the rows of that source state it. When a query declares a subject (`targets`, `files` or `changed`), what only queries without one (`entrypoints`, `workspace` map) hold and no connection cites goes to separate context sections, which `summary` cuts at 25 rows each; unknown findings stay with the answer and `details` lists everything. |
| `answer.json` (the answer folder) | `kind: "composition"` with normalized tables under `graph`, source states and issues under `coverage`, and repeat queries under `requests`. Every producer, engine, read and support is retained. |

There is no `select` or pagination on compose: for more evidence about one source, run the original tool with its
`select`/`page`. For a recoverable source (`entrypoints`, `callers`, `impact`) the repeat request is `pinned-replay`
carrying the original `mcp-r1` assertion; `importers`, `outline`, `workspace` and `decisions` repeat as `fresh-read`.
A root `expect` checks `verification.identity` (`mcp-c1`) of the whole composition; a changed or unavailable context
fails explicitly instead of returning a different answer. Exact repeated positive observations can corroborate across
producer policy versions while preserving both versions; derived connections keep strict producer compatibility.

**Use compose when** two or more independent queries about the same repository or change are needed together and you
already know their coordinates (for example `callers` of a symbol plus the `entrypoints` of its repository). **Do not
use it** when a later query needs a coordinate an earlier one returns (call the first, then the next), when you need a
consistent instant across repositories (captures are not atomic), or when one query already answers the question: it
reruns every query and keeps no final results, so it can cost more analysis time than reading answers you already have.

### 6. Read the answer correctly

A CLI or query-protocol fact has this envelope; MCP text modes return a smaller receipt as described below:

```text
schema     contract version of the envelope (currently "0.21.0")
snapshot   what was read: { repo, kind: "sha", sha } or { repo, kind: "live", head, stateId }
producer   ye-ast name and version
inputs     trust mode, declared scope, change selection, budget, declared build outputs read
evidence   [{ path, line, endLine? }] that support the value
status     complete | partial | unknown
value      the fact itself (in the MCP, the answer.json of the answer folder, when status is known)
```

| `status` | Means | What you report |
|---|---|---|
| `complete` | Everything inside `inputs.declaredScope`, and the part of the change `inputs.declaredConfig.changed` selects, was read | The answer, and that it holds **inside** the declared scope and selection only |
| `partial` | The answer stops at each entry in `cuts`; what lies past a cut is **not known** | Inspect cuts whose missing information matters to the task. Increase a traversal bound when applicable; ambiguous targets, dynamic URLs and missing extractors require source evidence or a declaration, not a larger walk budget. |
| `unknown` | ye-AST cannot tell; `reason` says why | The reason. **Never** translate it into "no impact" |

> [!WARNING]
> A complete empty list means no recorded result within its declared scope. `unknown` or a cut is not proof of absence; report the limitation.

A `partial` answer lists `cuts`, each `{ kind, at, limit? }`. `at[0]` is the anchor (a repo-relative path, `path::symbol`,
or the section name) and the following entries are places (`path:line`). The nine kinds:

| `kind` | Where the answer stopped | What to do |
|---|---|---|
| `depth` | The `budget.depth` bound ended the walk | Raise `depth` only if this cut matters to the task |
| `hub` | A file with more importers than `budget.hubFanIn` was not expanded | Raise `hubFanIn`, or query that file with `ye_ast_importers` |
| `caller-budget` | The `budget.expansions` bound, or a budget a host set on the export, stopped the read (`limit` says which value) | Raise it, or accept the limit |
| `node-cap` | A node cap ended the walk (declared in the contract) | Treat like any bound: report it |
| `unresolved-link` | A reference or call target the code does not decide (dynamic URL, ambiguous target) | Needs source evidence or a declaration, not a larger budget |
| `build-output` | A declared `node_modules` the answer did not read: a package the lockfile states at another version, a path that would not be read, a link out of it, or the live tree | Calls settle as without a declaration; reinstall from the lockfile or query a revision |
| `deadline` | A wall-clock deadline cut the read; such a fact is never stored | Retry narrower (`scope`, `changed`) |
| `section` | One section of a composite answer is itself incomplete | Read that section's own cuts |
| `not-exported` | An in-scope path was left out of the git export (symlink, unsafe path, case collision, submodule) | Not recoverable by ye-AST; report it |
| `no-extractor` | A source file whose language has no extractor yet (for example Kotlin or JavaScript) | Not covered; read it yourself |

An `unknown` answer (or an item inside a complete one) carries a `reason`: `no-extractor`, `no-project`, `out-of-scope`,
`index-unavailable`, `source-unreadable`, `unresolved`, `revision-unavailable` or `deadline`.

An item can also be `unknown` inside a `complete` answer: an entrypoint whose target the sources do not resolve, or a
source no `package.json` above it places in a project (`no-project`). The collection is complete because nothing bounded
it; the item says what could not be known at its place (RFC-0002 rule 2).

`complete` stays relative to the declared scope, and the scope now separates content from interpretation: `include`
selects the content the answer is about, and the configuration that interprets it — a `package.json`, a `tsconfig`, a
build file, a Spring `application` file, an OpenAPI document — is always read, so narrowing the scope never removes what
an extractor needs to place a source. `exclude` still wins over both, and a path a tool is asked about outside the scope
stays out of scope.

Also:

- Quote the `snapshot` when you report a fact, so the user knows which revision it describes.
- Unselected MCP summary/details return a strict receipt: `{ mode, status, snapshot }`, plus `reason` exactly when status is
  unknown. They do not include the fact body, cuts or sidecar arrays. `answer.json` (the folder every reply names) holds
  the redacted fact plus `mode: "full"` and applicable `repositoryRoots`, `freshness`, `resolution`, `live` and `workspaceLive` siblings; `_meta["ye-ast/live"]` also carries a
  stale notice. Full known facts require a value, partial facts require cuts, and unknown facts require a reason and no
  value. The published output schemas validate the common envelope, snapshot identity and principal family containers
  and coordinates, not every domain leaf. Full payloads permit additive public fields; receipts are strict.
- The MCP has no `full` mode: `mode` is `summary` or `details`, and `detail`, `full` and `mode: "full"` are rejected;
  there are no compatibility aliases. A client may expose both text and structured content to a model; do not assume
  either channel is hidden. The guide at the top of `answer.json` navigates the result instead of repeating the family
  listing.
- Coverage exclusions, traversal cuts and presentation omissions are different: scope excludes analysis, cuts record
  bounded or unresolved analysis, and omissions count recorded items hidden from text and recoverable in `answer.json`.
- For foreign evidence, choose its declared owner with `repo` and its recorded SHA with `revision` for a related
  `outline` or `callers` query. Base-side modules use the recorded merge-base SHA. Symbol names may match multiple
  declarations. An undeclared owner needs an updated host registration or an instance bound to that clone. A live
  follow-up is a fresh read: compare its head and stateId with the earlier result; a past live state cannot be requested.
- A place carries its span when its declaration is longer than one line: `src/a.ts:3-9`. An impacted symbol or a seed
  prints the same span (`3-9 A.seed`), so a read can name exactly the range it needs.
- A declaration of a language with a signature reader (TypeScript, JavaScript, Java) prints its header in the place of
  its name: always in `outline`, and wherever one file holds several declarations of that name; for the symbols of
  `callers` and `impact`, entrypoint handlers and trace steps, in `details`. A reply states it once per declaration. A
  bare name there means an earlier row stated it or no reader produced one, never that it takes no parameters.
- A line of a reply or of a fault is always written by ye-ast: a line break or another control character inside a path,
  a name or a literal of the repository prints as its escape (`\n`, `\u2028`). `answer.json` holds the value itself.
- A symbol reached through another one prints `via <file>:<symbol> at <lines>`: the lines are **inside the symbol itself**,
  the places where it depends on what reached it; a recorded dependency does not by itself prove a change is needed. When the store places no line for that dependence, the same slot names what it is instead: `(call)`,
  `(reference)`, `(contains)`, `(dispatch)`, `(relation)`, `(import)`; none of them is a missing answer. An `at` list with
  no parenthetical is a call.
- Summary and details state status, scope and snapshot; refreshed reads also show remote freshness and pinned revisions.
  Full text acknowledges the status and guides navigation of the structured result and its available sidecars.
- `_meta["ye-ast/live"]` on a local live answer means the working tree moved during the read; the answer may be stale. Workspace notices appear in `_meta["ye-ast/workspace-live"]` in every mode and identify the repository and captured snapshot. A staleness-unavailable notice does not claim freshness.
- An `isError` result carries a fault kind on its first text line and the same `{ kind, detail, entries? }` in
  `_meta["ye-ast/fault"]`; see the next step.

### 7. Failures and what they mean

A CLI fault prints `ye-ast: <kind>: <detail>` on stderr; an MCP fault is an `isError` result whose first text line
names the kind and whose `_meta["ye-ast/fault"]` holds `{ kind, detail, entries? }`. A fault is never an empty fact.

| Fault `kind` | Cause | Action |
|---|---|---|
| `unreadable`, `not-repository-root` | The path does not exist, is not readable, or is a subdirectory of a repository | Fix the path; pass the repository root |
| `unknown-revision`, `no-merge-base`, `object-missing` | The revision does not resolve, has no merge base with `base`, or the object is absent from the local clone (partial clone) | Check the revision; nothing is fetched under `untrusted` |
| `git-failed`, `export-write-failed` | git or the snapshot export failed | Report the detail; do not retry in a loop |
| `live-requires-trusted` | `live` used without a `trusted` declaration | Ask the user, or answer from a revision |
| `unsupported-object-format`, `live-mirror-failed` | The live mirror could not be built or read | Answer from a revision; report the detail |
| `unknown-symbol` | Nothing declares that symbol at that revision, a line range covers no declaration and no code (past the end of the file, or only blank and comment lines), or a requested file is no entry the revision holds | The error lists the symbols each file declares and, for a file the snapshot does not hold, the snapshot paths that could be asked instead; use one, or a line range inside a declaration (`ye_ast_outline` lists their spans) |
| `unknown-scope-path` | No `include` glob selected a held path | Correct the globs (`globs` lists the unmatched patterns) |
| `unknown-change-path` | A `changed` glob selected no changed path | Correct the globs (`globs` lists the ones that matched nothing) |
| `invalid-hypothesis`, `contradictory-revisions` | A `ye_ast_contract_consequences` hypothesis is malformed or unsupported (`index` names it), or the bound revision contradicts `head` | Fix that hypothesis, or bind the repository to `head`. An operation no repository serves is not a fault: it is an `unknown` answer |
| `unknown-repository`, `ambiguous-repository` | `repo` is not a declared ID (or is declared twice); `available` lists the IDs | Use a declared ID, or update the host registration |
| `duplicate-repository` | Names the colliding zero-based `repos` entries and repository id, including the launch repository when involved; persisted duplicates name the id | Keep one entry with the intended id and revision; correct persisted duplicates in the host workspace declaration |
| `duplicate-workspace-source`, `workspace-capture-unavailable`, `workspace-replay-mismatch`, `result-changed` | A workspace request names a repository twice, a capture failed, or a replay or `expect` no longer matches the source | Fix the request, or run the query again without `expect` and report the new identity |
| `invalid-answer-bytes` | `answerBytes` is not a positive integer | Pass a positive `answerBytes`, or omit it for the default |
| `unknown-gateway-repository` | A workspace gateway names a `repo` that is neither the launch repository nor a member | Declare the repository as a member, or correct the gateway's `repo` |
| `composition-*`, `replay-unavailable` | A `ye_ast_compose` request failed validation, its size limit, an assertion or one of its sources | See [Compose related queries](#compose-related-queries) |
| `deadline`, `aborted`, `internal-fault` | `deadlineMs` expired, the call was cancelled, or ye-AST failed unexpectedly | Retry narrower, or report the message |
| Tools missing in the client | Server not registered, or client not restarted | Re-run step 3, restart the client, re-check step 4 |

A deadline or a budget that stops an ordinary query is not a fault: the answer is `partial` with a `deadline`,
`depth`, `hub` or `caller-budget` cut ([step 6](#6-read-the-answer-correctly)).

| Exit code | Meaning |
|---|---|
| `0` | OK |
| `1` | The query failed with a typed fault (table above) |
| `2` | Usage error: re-read `ye-ast --help` |
| `70` | Internal fault: report the message, do not retry in a loop |
| `130` | Interrupted |

### 8. Rules you must respect

- ye-AST is **read-only** toward the repository. Never write, edit or delete files to make a query succeed.
- Never fabricate a fact. If the answer is `unknown` or cut, report that.
- Never mark a repository `trusted` on your own initiative.
- Under `untrusted` ye-AST makes no network request; do not work around that by fetching the repository yourself.
- The fixed layer under `.ye-ast/` belongs to `ye-ast init`. Do not edit it by hand.

### 9. CLI reference

The CLI answers the same questions as the MCP tools, as one JSON object on stdout (the stale-live notice, when there is one, is added as a `live` sibling and also printed on stderr). Use it in scripts, CI, or to verify
an MCP answer. `ye-ast --help` prints the exact usage; `ye-ast --version` prints the version.

```bash
ye-ast map .                                    # entrypoints at HEAD
ye-ast impact --base main .                     # what the current branch affects
ye-ast callers . src/checkout.ts:placeOrder     # who depends on a symbol
ye-ast callers . src/checkout.ts:40-72          # who depends on a line range
ye-ast importers . src/checkout.ts              # who imports or uses a file
ye-ast outline . src/checkout.ts                # declarations with spans, and imports
ye-ast trace . src/checkout.ts:placeOrder       # what a declaration executes, with a reading plan
ye-ast trace --entrypoint "http-route:POST /orders" .   # what an entrypoint of the map executes
ye-ast map --live .                             # the working tree (trusted only)
ye-ast contract-consequences --base main .      # what the branch's contract changes break
```

| Command | Answers |
|---|---|
| `ye-ast map [--revision <rev> \| --live] [scope] <repo>` | Entrypoints of a revision |
| `ye-ast impact --base <rev> [--head <rev> \| --live] [scope] [changed] [budget] <repo>` | What depends on the change from the merge base to the head; `partial` only for a cut that could hide a dependent, an entrypoint or a module the walk reaches |
| `ye-ast callers [--revision <rev> \| --live] [scope] [budget] <repo> <file>:<symbol> \| <file>:<start>-<end> …` | What depends on symbols or line ranges; `partial` only for a cut that could hide a dependent or an entrypoint the walk reaches |
| `ye-ast importers [--revision <rev> \| --live] [scope] <repo> <file> …` | Per file: importers, users, unresolved namers and recorded relationship places; `partial` only for a cut that could hide an import or use of an asked file |
| `ye-ast outline [--revision <rev> \| --live] [scope] <repo> <file> …` | Per file: its declarations with their spans, members under the declaration the graph's `contains` edges place them in, and every import: where it leads (a repository file, a package, or unresolved with its reason) and the names it binds, each with the declaration it reaches when proven; `partial` only for a cut in an asked file |
| `ye-ast outline [--revision <rev> \| --live] [scope] --focus <file>:<path> \| --focus <file>:<line> … <repo>` | Only the declarations a dotted path (`Class.member`, a bare name at any depth) or a line selects, each with its containers, its subtree, how many of the file's declarations were omitted and what its own body uses outside itself (a declaration with file and line, a package or a global; an unproved use is a cut); the path is the one `callers` accepts |
| `ye-ast trace [--revision <rev> \| --live] [scope] [--depth <n>] [--expansions <n>] [--entrypoint <kind>:<name>]… <repo> [<file>:<symbol> \| <file>:<start>-<end>] …` | What the selected declarations execute, in the order their bodies call it: each declaration expanded once, proven terminal callees folded into leaves, calls leaving the repository grouped by module, the HTTP requests, published messages and framework data operations a declared client makes as `effects` (data carries the operation, read/write/unknown access and an optional proven entity; an undecided HTTP/message target is an `unresolved-link` cut naming its library), unsettled calls as `unresolved-link` cuts with their candidates, and the reading plan of the spans to open; `partial` only for a cut that could hide a step or an effect of the walk. `--entrypoint`, instead of declarations, starts at the handler of every entrypoint of the map with that kind and name (`http-route:POST /orders`, `ui-route:/orders/:id`, split at the first colon), a UI route at its component; a name the map does not hold is the `unknown-entrypoint` fault listing the names of that kind |
| `ye-ast workspace [--revision <rev>] [--offline] [scope] <repo>` | The outward names the bound repository and the workspace it persists state, the local repository that serves each, and the names nothing serves |
| `ye-ast decisions [--revision <rev>] [--offline] [scope] <repo>` | The gaps the same workspace leaves to the user, each with every option the workspace can verify, and the call sites it cannot decide as undecided items |
| `ye-ast contract-consequences --hypothesis <json> [--hypothesis <json>]… [--revision <rev>] [scope] <repo>` | Per hypothesis (`{ "method", "path", "target": "response"\|"request", "property", "change" }`), in the order given: the consumer uses or request producers the change reaches, each with its verdict and chain, and every lost flow as an `unknown` finding, over the workspace the repository persists; a call site the topology matcher excludes from an answer's operation does not make that answer `partial` |
| `ye-ast contract-consequences --base <rev> [--head <rev>] [scope] <repo>` | The hypotheses a contract diff implies, derived from the contract both revisions state, each answered as above and naming the rules of the differences it follows, plus the derivation: every difference classified by its rule (`response-property-became-nullable`, `operation-removed`, …) and level (`breaking`, `review`, `compatible`), and the places it could not be derived or classify |
| `ye-ast init --trust trusted\|untrusted [--workspace <file>] [<repo>]` | Declares the trust mode (the repository defaults to `.`), writes the fixed layer (and the workspace manifest given, once every repository it names is a readable repository root), prints the MCP registration |
| `ye-ast init --trust trusted\|untrusted [--workspace <file>] --repo <id> <path> [--repo <id> <path>]… <launch-repo>` | The batch form of step 2: one trust choice for several roots; prints a JSON report, then the MCP registration |
| `ye-ast mcp [<launch-root>] [--repo <id> <root>]…` | Read-only stdio MCP server with a declared repository catalog |
| `ye-ast serve` | The query protocol over stdio, one JSON-RPC 2.0 message per line |
| `ye-ast daemon` | The per-user daemon in the foreground ([ADR-0157](docs/architecture/adr/0157-one-per-user-daemon-keeps-the-read-query-families-warm-for-the-cli-and-the-mcp-server.md)): `ye-ast mcp` and `ye-ast init` start it detached, and the query commands and the MCP server answer through it when it runs, in process otherwise, with the same bytes; it exits after 30 minutes without a client. `YE_AST_DAEMON=off` keeps every command in process |

| Option group | Syntax |
|---|---|
| `scope` | `[--include <glob>]… [--exclude <glob>]…` over repository-relative paths, on every query command; without `--include` every path is included; `--exclude` wins. An entirely unmatched `--include` is an `unknown-scope-path` fault; a partial miss is reported on the answer |
| `changed` | `[--changed <glob>]…` on `impact` only: globs over the changed paths that seed the walk; a glob that selects no changed path is an error (`unknown-change-path`) |
| `budget` | `[--depth <n>] [--hub-fan-in <n>] [--expansions <n>]` on `impact` and `callers`, `[--depth <n>] [--expansions <n>]` on `trace`; positive integers, no defaults |
| `--live` | Reads the working tree of a repository declared `trusted` from ye-AST's own mirror, instead of a revision. Replaces `--revision` (`map`, `callers`, `importers`, `outline`, `trace`) or `--head` (`impact`; `--base` stays). Using both is a usage error (exit `2`); `workspace`, `decisions` and `contract-consequences` take no `--live`. A stale answer adds one stderr line |
| `--offline` | `workspace` and `decisions` only: read every repository from its own clone and refresh no declared remote, as under `untrusted` |
| `--repo-id` | Names the repository in every snapshot; without it the name is the directory of the repository's main worktree, so every linked worktree of one repository answers the same name |
| `--measure` | Writes one JSON measurement line per query and per index build to stderr, never stdout |

`--workspace <file>` on `init` persists the manifest as `.ye-ast/workspace.json`:
`{ "repos": [{ "path", "id", "revision", "remote" }], "gateways": [{ "prefix", "repo" }] }`. A relative repository path is
stored as written and resolved against the installed repository; a `remote` is the source of truth a trusted
repository's queries refresh into ye-AST's own mirror. Use `ye_ast_decisions` to see which entries the workspace leaves
to the user.

#### Query protocol

`ye-ast serve` speaks `ye-ast-query` version 1 (JSON-RPC 2.0, one message per line; stdout carries only protocol
lines). The server first sends a `hello` notification with the protocol name, version and producer. A client must send
`trust.declare` with `{ "mode": "untrusted" }` before any query; `trusted` is refused (`trust-unsupported`).

| Method | Meaning |
|---|---|
| `trust.declare` | Declares the trust mode of the session (`untrusted` only) |
| `entrypoints.map` | `map` |
| `impact.ofChange`, `impact.callers`, `impact.importers` | `impact`, `callers`, `importers` |
| `outline.files` | `outline` |
| `workspace.outwardNames`, `decisions.decisions` | `workspace`, `decisions` |
| `cancel` (notification) | Aborts the in-flight request named by `params.id` |

A request can carry `deadlineMs` in its params; an expired one answers with a `deadline` error. Errors carry a stable
code and `data.kind` (the fault kinds of step 7, plus `parse-error`, `invalid-request`, `method-not-found`,
`invalid-params`, `internal-error`, `trust-not-declared`, `trust-unsupported`). The query protocol carries mixed live and
committed workspace selectors, but default `ye-ast serve` runs untrusted, ignores user trust records and refuses live
workspace reads. MCP and library live reads require repository trust. The `workspace` and `decisions` CLI commands and
local query RPCs use committed revisions. Protocol workspace results retain host read-location metadata in
`repositorySources` for compatibility.

<details>
<summary><b>Embedding the engine as a library</b></summary>

For a host that runs the engine in its own process:

```js
import { composeQueries } from "ye-ast-mcp";

const { entrypoints, impact } = composeQueries({ indexCache: "/var/cache/ye-ast" });
const result = await impact.callers({
  repo: "/path/to/repo",
  repoId: "my-app",
  revision: "HEAD",
  targets: [{ file: "src/checkout.ts", symbol: "placeOrder" }],
});
```

`composeQueries` returns the read query families (`entrypoints`, `impact`, `outline`, `workspace`, `workspaceImpact`, `decisions`, `contractConsequences`) and `warmLive`, plus the redaction and repository-naming helpers; nothing it exposes can write.

`contractConsequences.ofHypotheses` answers written request/response hypotheses and `contractConsequences.ofChange` a
diff; both return one composite fact ([the surface design](docs/architecture/rfc/0023-consequences-surfaces.md)).

</details>

<details>
<summary><b>How it is built</b></summary>

```mermaid
flowchart LR
    subgraph Entry["Driving adapters"]
        CLI["ye-AST CLI"]
        MCP["ye-ast mcp"]
        PROTO["ye-ast serve"]
    end
    subgraph Core["Core library"]
        UC["Query families<br/>entrypoints · callers · importers · impact"]
    end
    subgraph Tech["Driven adapters"]
        IDX["Code index"]
        LANG["TypeScript / Java<br/>syntax, routes, DI"]
        GIT["git<br/>revisions, diff"]
    end
    CLI --> UC
    MCP --> UC
    PROTO --> UC
    UC --> IDX
    UC --> LANG
    UC --> GIT
```

The core is a library with ports; the CLI, the MCP server and the query protocol are thin adapters over it. The same
core answers a one-shot `ye-ast impact` in CI and an on-demand `ye_ast_impact` from an agent. Design records live in
[docs/architecture](docs/architecture/README.md).

</details>

<details>
<summary><b>Development</b></summary>

```bash
nvm use
npm ci
npm run check     # typecheck + architecture rules + tests
npm run cli -- map .
```

`npm run arch:check` enforces the layers: domain and ports never reach a Node built-in, application never reaches an
adapter, and an entrypoint never imports another entrypoint.

</details>

---

<div align="center">

Apache-2.0 · See [LICENSE](LICENSE)

<img src="https://capsule-render.vercel.app/api?type=waving&height=90&color=0:3a3a3a,100:111111&section=footer" alt="" width="100%" />

</div>

Trace can read explicitly declared client-library sources with `trace --workspace <manifest.json> [--offline]`, or
`workspace`/`offline` on `ye_ast_trace` and composed trace queries. The existing workspace manifest supplies local
repositories; artifact-proven dependency closures determine which library sources extraction reads. Omit workspace
for the unchanged local-only answer. Undecidable runtime URL policies remain cuts. Compose relates trace effects to
other observations through shared call-place evidence, without implying causality.

MCP query tools accept optional `answerBytes`, a nonnegative UTF-8 text byte limit. It is an upper bound: a larger value adds nothing. A request overrides the host limit. Without either the text is unbounded. A reply the limit does not hold keeps the requested mode and is filled in order: the status and one count per section, the page asked for, the rows of the answer, the places of the cuts, then the context; what is left out is counted. When the limit does not hold the status and the counts, the reply is an `answer-over-bound` error whose metadata includes the status and the narrowing inputs even when no text fits. A fault keeps its kind and its next step. `answer.json` remains complete. Set the host limit with `ye-ast mcp --answer-bytes <n>` or include it in the registration printed by `ye-ast init --answer-bytes <n>`.
