import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ask, attached, echoServe, scratchRuntime, TEST_INSTALLATION, testLink, until } from "./daemon.testing.ts";
import { isAlive } from "./daemon-lock.ts";
import { runSupervisor, type WorkerMessage } from "./supervisor.ts";
import { runWorkerHost } from "./worker-host.ts";

const VERSION = "1.2.3";
let runtime: Awaited<ReturnType<typeof scratchRuntime>>;

beforeEach(async () => {
  runtime = await scratchRuntime();
});

afterEach(async () => {
  await runtime.remove();
});

test("a worker stays while a client is attached or a call runs, and exits once idle", async () => {
  let exited = false;
  let host: Promise<unknown> | undefined;
  const stop = new AbortController();
  const served = runSupervisor({ directory: runtime.directory, installation: TEST_INSTALLATION, version: VERSION, idleMs: 60_000, pid: process.pid, isAlive, signal: stop.signal, spawnWorker: () => {
    const toSupervisor = new EventEmitter();
    const channel = Object.assign(new EventEmitter(), { send: (message: WorkerMessage) => toSupervisor.emit("message", message) });
    const running = runWorkerHost({ channel, pid: 1, idleMs: 30, start: (repo, configuration) => echoServe(repo, configuration, 1) }).then(() => (exited = true));
    host = running;
    return {
      send: (message, handle) => (channel.emit("message", message, handle), true),
      once: (_event, listener) => void running.then(listener),
      on: (event, listener) => toSupervisor.on(event, listener),
      kill: () => true,
    };
  } });
  const link = testLink(runtime.directory, VERSION);
  const socket = await attached(link, "/repo");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(exited, false);
  socket.destroy();
  await host;
  assert.equal(exited, true);
  stop.abort();
  await served;
});

test("a crashed worker takes only its own clients down, and the next attach of its repository starts a new one", async () => {
  const stop = new AbortController();
  const children: number[] = [];
  const served = runSupervisor({ directory: runtime.directory, installation: TEST_INSTALLATION, version: VERSION, idleMs: 60_000, pid: process.pid, isAlive, signal: stop.signal, spawnWorker: () => {
    const child = fork(join(import.meta.dirname, "echo-worker.testing.ts"), [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    children.push(child.pid!);
    return child;
  } });
  try {
    const link = testLink(runtime.directory, VERSION);
    const a = await attached(link, "/a");
    const b = await attached(link, "/b");
    const pidA = ((await ask(a, 1, "echo")) as { pid: number }).pid;
    const pidB = ((await ask(b, 1, "echo")) as { pid: number }).pid;
    assert.notEqual(pidA, pidB);
    const lost = new Promise((resolve) => a.once("close", resolve));
    process.kill(pidA, "SIGKILL");
    await lost;
    assert.equal(((await ask(b, 2, "echo")) as { pid: number }).pid, pidB);
    const again = await link.attach("/a", {});
    if (again.kind !== "attached") return assert.fail(again.kind);
    const renewed = ((await ask(again.socket, 1, "echo")) as { pid: number }).pid;
    assert.notEqual(renewed, pidA);
    assert.ok(children.includes(renewed));
  } finally {
    stop.abort();
    await served;
    await until(() => children.every((pid) => !isAlive(pid)), 10_000);
  }
});

test("a client that attaches while the worker of its repository dies is served by a new one", async () => {
  const stop = new AbortController();
  const children: number[] = [];
  const served = runSupervisor({ directory: runtime.directory, installation: TEST_INSTALLATION, version: VERSION, idleMs: 60_000, pid: process.pid, isAlive, signal: stop.signal, spawnWorker: () => {
    const child = fork(join(import.meta.dirname, "echo-worker.testing.ts"), [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    children.push(child.pid!);
    return child;
  } });
  try {
    const link = testLink(runtime.directory, VERSION);
    const first = await attached(link, "/a");
    const dying = ((await ask(first, 1, "echo")) as { pid: number }).pid;
    first.on("error", () => undefined);
    /** A stopped worker takes nothing it is handed, as one that crashed and whose exit nobody read yet. */
    process.kill(dying, "SIGSTOP");
    const attaching = link.attach("/a", {});
    await new Promise((resolve) => setTimeout(resolve, 200));
    process.kill(dying, "SIGKILL");
    const again = await attaching;
    assert.ok(again.kind === "attached", again.kind);
    assert.notEqual(((await ask(again.socket, 1, "echo")) as { pid: number }).pid, dying);
  } finally {
    stop.abort();
    await served;
    await until(() => children.every((pid) => !isAlive(pid)), 10_000);
  }
});

test("a worker that dies before it says it is ready is replaced once, and its client is then let go", async () => {
  const stop = new AbortController();
  let spawned = 0;
  const served = runSupervisor({ directory: runtime.directory, installation: TEST_INSTALLATION, version: VERSION, idleMs: 60_000, pid: process.pid, isAlive, signal: stop.signal, spawnWorker: () => {
    spawned += 1;
    const child = new EventEmitter();
    setImmediate(() => child.emit("exit"));
    return { send: () => true, once: (event, listener) => child.once(event, listener), on: (event, listener) => child.on(event, listener), kill: () => true };
  } });
  await assert.rejects(attached(testLink(runtime.directory, VERSION), "/a"), /failed/);
  assert.equal(spawned, 2);
  stop.abort();
  await served;
});
