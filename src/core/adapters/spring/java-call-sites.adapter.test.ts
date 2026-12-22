import { test } from "node:test";
import assert from "node:assert/strict";
import type { LibrarySource } from "../../domain/topology/library-source.ts";
import type { SourceFile } from "../../ports/entrypoint-extractor.port.ts";
import { createJavaParser } from "../tree-sitter/java-parser.adapter.ts";
import { createJavaCallSites, javaCallSitesOf, type JavaSiteReader } from "./java-call-sites.adapter.ts";
import { stagedSelections } from "./java-call-site-owner.ts";
import { invocationsOf } from "./java-invocations.ts";
import { fieldBindings } from "./java-members.ts";

const PORT = { path: "src/main/java/app/Probe.java", content: `package app;
class Controller { private Port port; void run() { port.send(1); } }
interface Port { void send(int s); }
class Sender implements Port { public void send(int s) {} }` };

const fieldLookup = {
  fieldOf: (owner: Parameters<typeof fieldBindings>[0], name: string) => {
    const binding = fieldBindings(owner).get(name);
    return binding === undefined ? undefined : { binding, owner };
  },
};

/** The proofs the pipeline hands its readers, and whether every staged selection stays unproven. */
async function pipeline(files: readonly SourceFile[], libraries: readonly LibrarySource[] = []): Promise<{ proofs: unknown[]; unproven: boolean[] }> {
  const proofs: unknown[] = [];
  const unproven: boolean[] = [];
  const capture: JavaSiteReader = {
    transport: "http",
    *read(project, _configuration, _owned, _repo, _nested, proof) {
      proofs.push(proof);
      const call = project.types.flatMap(invocationsOf).find((invocation) => invocation.node.childForFieldName("name")?.text === "send");
      assert.ok(call !== undefined);
      unproven.push(stagedSelections(call, project, fieldLookup, call.type, proof).every(({ proven }) => !proven));
      return [];
    },
  };
  javaCallSitesOf(await createJavaParser(), files, libraries, "probe", [capture]);
  return { proofs, unproven };
}

test("a JVM source no extractor reads leaves the staged selection unproven", async () => {
  const kotlin = { path: "src/main/kotlin/app/Other.kt", content: "package app\nclass Other : Port { override fun send(s: Int) {} }" };

  assert.deepEqual(await pipeline([PORT, kotlin]), { proofs: [{ unparsed: [], unreadJvm: true, scansInterfaces: false }], unproven: [true] });
});

test("a library the parse left unread leaves the staged selection unproven", async () => {
  const library = (path: string, content: string): LibrarySource => ({ repo: "lib", path, content });

  assert.deepEqual(await pipeline([PORT], [library("Bad.java", "class Bad { void broken( }")]), { proofs: [{ unparsed: [{ path: "(library)/lib/Bad.java", line: 1 }], unreadJvm: false, scansInterfaces: false }], unproven: [true] });
});

test("every reader of one pipeline walks the one reading of the project's calls", async () => {
  const read: unknown[] = [];
  const reader = (transport: JavaSiteReader["transport"]): JavaSiteReader => ({ transport, *read(...[, , , , , , calls]) {
    read.push(calls);
    return [];
  } });

  javaCallSitesOf(await createJavaParser(), [PORT], [], "probe", [reader("http"), reader("event")]);

  assert.equal(read.length, 2);
  assert.equal(read[0], read[1]);
  assert.ok((read[0] as { invocations: readonly unknown[] }).invocations.length > 0);
});

const CLIENT = { path: "src/main/java/app/Client.java", content: `package app;
import org.springframework.web.client.RestTemplate;
class Client {
  private final RestTemplate rest = new RestTemplate();
  String stock() { return rest.getForObject("http://stock/items", String.class); }
  String order() { return rest.getForObject("http://orders/one", String.class); }
}` };

test("a reading given a turn awaits it between the sources it reads and answers the sites it answers without one; a turn that rejects ends the reading", async () => {
  const reader = createJavaCallSites(await createJavaParser());
  const files = [PORT, CLIENT, { ...PORT, path: "src/main/java/app/Copy.java", content: PORT.content.replaceAll("Controller", "Other").replaceAll("Port", "Gate").replaceAll("Sender", "Gatekeeper") }];
  const without = await reader.placed(files, "probe");
  let turns = 0;
  const turned = await reader.placed(files, "probe", [], { between: async () => void (turns += 1) });

  assert.ok(without.length > 0);
  assert.deepEqual(turned, without);
  assert.ok(turns >= files.length, `${turns} turns over ${files.length} sources`);
  await assert.rejects(reader.placed(files, "probe", [], { between: async () => { throw new Error("cut"); } }), /cut/);
});
