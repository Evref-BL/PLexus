import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { storeRoot } from "../../src/home.js";
import { childPid, type FakeVmBehaviour, installFakeVm, isAlive, vmPid, writeFakeImage } from "../support/fakeVm.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
/** Writes down, from within the server, each signal that reaches it: a sender only knows it sent one. */
const recorder = fileURLToPath(new URL("../../../../scripts/record-server.mjs", import.meta.url));
const directories: string[] = [];
const children: ChildProcess[] = [];
const timers: NodeJS.Timeout[] = [];
const servers: net.Server[] = [];
/** The processes a test saw, killed after it should it leave one running. */
const vms: number[] = [];
afterEach(() => {
  timers.splice(0).forEach(clearTimeout);
  for (const server of servers.splice(0)) server.close();
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const pid of vms.splice(0)) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** A home whose scope `S` holds image probe, which the fake VM runs as `behaviour` says. */
function homeWithImage(behaviour: FakeVmBehaviour, disposable = true): { home: string; directory: string; imagePath: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "plexus-mcp-close-"));
  directories.push(home);
  const directory = path.join(storeRoot(home), "S-probe");
  const imagePath = path.join(directory, "S-probe.image");
  writeFakeImage(imagePath, behaviour);
  fs.writeFileSync(path.join(directory, "S-probe.changes"), "");
  fs.writeFileSync(path.join(directory, "pharo.version"), "140");
  fs.mkdirSync(path.join(directory, "plexus"));
  fs.writeFileSync(path.join(directory, "plexus", "created.properties"), disposable ? "disposable=true\n" : "");
  // A create prepares its image headless, which the fake VM takes on POSIX only.
  installFakeVm(path.join(home, "profiles", "vms", "140-x64"), { headless: process.platform !== "win32" });
  return { home, directory, imagePath };
}

/** `plexus` run with `args` on `home`, which joins no telemetry study. */
function plexus(
  home: string,
  args: string[],
  options: { detached?: boolean; env?: NodeJS.ProcessEnv; through?: string[] } = {},
): ChildProcess {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_") && key !== "PLEXUS_TELEMETRY"));
  const child = spawn(process.execPath, [...(options.through ?? []), cli, ...args, "--home", home, "--scope", "S"], {
    env: { ...env, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, ...options.env },
    stdio: ["pipe", "pipe", "ignore"],
    detached: options.detached === true,
  });
  children.push(child);
  return child;
}

/** How the process ended: its exit code, or the signal that ended it. */
function ending(child: ChildProcess): Promise<number | NodeJS.Signals | null> {
  return new Promise((resolve) => child.on("close", (code, signal) => resolve(code ?? signal)));
}

/** `plexus mcp` in scope `S` of `home`, and a 2026-07-28 host calling its tools. */
function serving(home: string, options: Parameters<typeof plexus>[2] = {}) {
  const record = path.join(home, "received.jsonl");
  const child = plexus(home, ["mcp"], {
    ...options,
    // Not in NODE_OPTIONS, which the fake VM, Node too, would take: it then refuses a program named .image.
    through: [...(options.through ?? []), "--import", pathToFileURL(recorder).href],
    env: { PLEXUS_CHECK_RECORD: record, ...options.env },
  });
  const answered = new Map<number, (text: string) => void>();
  let buffer = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)) as { id?: number; result?: { content?: Array<{ text: string }> } };
      buffer = buffer.slice(end + 1);
      if (message.id !== undefined) answered.get(message.id)?.(message.result?.content?.[0]?.text ?? "");
    }
  });
  let id = 0;
  const ask = (method: string, params: object) =>
    new Promise<string>((resolve) => {
      id += 1;
      answered.set(id, resolve);
      const meta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      };
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } })}\n`);
    });
  const call = (name: string, args: Record<string, unknown>) => ask("tools/call", { name, arguments: args });
  /** What reached the server, in order: signals, `EOF`, and `exit <code>`. */
  const received = () =>
    fs.readFileSync(record, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { what: string }).what).slice(1);
  return { child, ask, call, received, ended: ending(child) };
}

/**
 * Closes the server as the MCP SDK's stdio client does: its input first,
 * then SIGTERM two seconds later, and SIGKILL two seconds after that.
 */
function closeAsHostsDo(child: ChildProcess, { inputFirst }: { inputFirst: boolean }): void {
  if (inputFirst) {
    child.stdin!.end();
    timers.push(setTimeout(() => child.kill("SIGTERM"), 2_000));
    timers.push(setTimeout(() => child.kill("SIGKILL"), 4_000));
  } else {
    child.kill("SIGTERM");
    timers.push(setTimeout(() => child.kill("SIGKILL"), 2_000));
  }
}

/** The VM that answers for the image, from the endpoint its start wrote. */
function servingVm(directory: string): number {
  return Number(/pid=(\d+)/.exec(fs.readFileSync(path.join(directory, "plexus", "endpoint.properties"), "utf8"))![1]);
}

/**
 * A `ps` that waits while `slow` holds a number of seconds, and lists no VM
 * while `blind` is there, and the environment that puts it before the
 * system's.
 */
function ownProcessList(home: string): { env: NodeJS.ProcessEnv; slow: string; blind: string } {
  const directory = path.join(home, "bin");
  const slow = path.join(home, "slow");
  const blind = path.join(home, "blind");
  fs.mkdirSync(directory);
  fs.writeFileSync(
    path.join(directory, "ps"),
    `#!/bin/sh
[ -e '${slow}' ] && sleep "$(cat '${slow}')"
[ -e '${blind}' ] && { /bin/ps "$@" | grep -v '[.]image'; exit; }
exec /bin/ps "$@"
`,
    { mode: 0o755 },
  );
  return { env: { PATH: `${directory}${path.delimiter}${process.env.PATH}` }, slow, blind };
}

/** The processes on the images of this home, as the system lists them. */
function vmsOf(home: string): string[] {
  const table = execFileSync("ps", ["-axo", "pid=,args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return table.split("\n").filter((line) => line.includes(storeRoot(home)) && line.includes(".image"));
}

/** The image of `home` started, its VM and what the VM started, which `behaviour` says there is. */
async function startProbe(call: ReturnType<typeof serving>["call"], directory: string, imagePath: string, withChild: boolean): Promise<number[]> {
  expect(await call("image_start", { image: "probe", display: "interactive" })).toContain("probe");
  const pids = [servingVm(directory)];
  if (withChild) {
    await vi.waitFor(() => expect(childPid(imagePath)).toBeDefined(), { timeout: 10_000, interval: 20 });
    pids.push(childPid(imagePath)!);
  }
  vms.push(...pids);
  expect(pids.map(isAlive)).toEqual(pids.map(() => true));
  return pids;
}

/** How long hosts wait, after the first signal, before they kill the server. */
const hostWaitMs = 2_000;

/**
 * Sends the signals, each the given time after the one before, and SIGKILL
 * once a host would. Answers how the server ended, and how long after the
 * first signal.
 */
async function closeWith(
  { child, ended }: Pick<ReturnType<typeof serving>, "child" | "ended">,
  ...signals: Array<[signal: NodeJS.Signals, afterMs: number]>
): Promise<{ end: number | NodeJS.Signals | null; tookMs: number }> {
  const startedAt = performance.now();
  let at = 0;
  for (const [signal, afterMs] of signals) {
    at += afterMs;
    if (at === 0) child.kill(signal);
    else timers.push(setTimeout(() => child.kill(signal), at));
  }
  timers.push(setTimeout(() => child.kill("SIGKILL"), hostWaitMs));
  return { end: await ended, tookMs: performance.now() - startedAt };
}

// Windows has no signal to handle: killing a process there ends it outright.
describe.skipIf(process.platform === "win32")("plexus mcp closing", () => {
  it("stops the disposable image it started before it ends on a signal", async () => {
    const { home, directory } = homeWithImage("serve");
    const { child, call, ended } = serving(home);

    expect(await call("image_start", { image: "probe", display: "interactive" })).toContain("probe");
    const vm = servingVm(directory);
    vms.push(vm);
    expect(isAlive(vm)).toBe(true);

    closeAsHostsDo(child, { inputFirst: false });
    expect(await ended).toBe(143);
    expect(isAlive(vm)).toBe(false);
    expect(fs.existsSync(directory)).toBe(false);
  }, 30_000);

  it("stops a disposable image that does not answer its quit before a host that closed its input sends a signal", async () => {
    const { home, directory } = homeWithImage("deaf");
    const { child, call, ended } = serving(home);
    expect(await call("image_start", { image: "probe", display: "interactive" })).toContain("probe");
    const vm = servingVm(directory);
    vms.push(vm);

    closeAsHostsDo(child, { inputFirst: true });
    expect(await ended).toBe(0);
    expect(isAlive(vm)).toBe(false);
    expect(fs.existsSync(directory)).toBe(false);
  }, 30_000);

  it("stops a disposable image that does not answer its quit before a host that sent a signal kills it", async () => {
    const { home, directory } = homeWithImage("deaf");
    const { child, call, ended } = serving(home);
    expect(await call("image_start", { image: "probe", display: "interactive" })).toContain("probe");
    const vm = servingVm(directory);
    vms.push(vm);

    closeAsHostsDo(child, { inputFirst: false });
    expect(await ended).toBe(143);
    expect(isAlive(vm)).toBe(false);
    expect(fs.existsSync(directory)).toBe(false);
  }, 30_000);

  it("stops a disposable image whose start had not answered, with what its VM started", async () => {
    const { home, directory, imagePath } = homeWithImage("hang");
    const { child, call, ended } = serving(home);
    void call("image_start", { image: "probe", display: "interactive" });
    await vi.waitFor(() => expect(childPid(imagePath)).toBeDefined(), { timeout: 10_000, interval: 20 });
    const launched = [vmPid(imagePath)!, childPid(imagePath)!];
    vms.push(...launched);

    closeAsHostsDo(child, { inputFirst: false });
    expect(await ended).toBe(143);
    await vi.waitFor(() => expect(launched.map(isAlive)).toEqual([false, false]), { timeout: 2_000, interval: 20 });
    expect(fs.existsSync(directory)).toBe(false);
  }, 30_000);

  // One close of a host may reach the server as two signals: sent to the
  // process group of npx, which passes on what it gets, SIGTERM comes twice;
  // Claude Code sends SIGTERM 100 ms after SIGINT. PLexus's own start passes
  // on what it gets too, SIGQUIT included, when it moved to npm's Node.
  it.each([
    { signals: ["SIGTERM", "SIGTERM"], gapMs: 5, behaviour: "serve", exit: 143 },
    { signals: ["SIGTERM", "SIGTERM"], gapMs: 200, behaviour: "immovable", exit: 143 },
    { signals: ["SIGINT", "SIGTERM"], gapMs: 100, behaviour: "immovable", exit: 130 },
    { signals: ["SIGHUP", "SIGTERM"], gapMs: 50, behaviour: "parent", exit: 129 },
    { signals: ["SIGQUIT", "SIGQUIT"], gapMs: 5, behaviour: "immovable", exit: 131 },
  ] as const)("goes on closing when $signals.1 follows $signals.0 after $gapMs ms, the VM set to $behaviour", async ({ signals, gapMs, behaviour, exit }) => {
    const { home, directory, imagePath } = homeWithImage(behaviour);
    const server = serving(home);
    const launched = await startProbe(server.call, directory, imagePath, behaviour !== "serve");

    const { end, tookMs } = await closeWith(server, [signals[0], 0], [signals[1], gapMs]);
    expect(end).toBe(exit);
    expect(tookMs).toBeLessThan(hostWaitMs);
    expect(server.received()).toEqual([...signals, `exit ${exit}`]);
    expect(launched.map(isAlive)).toEqual(launched.map(() => false));
    expect(vmsOf(home)).toEqual([]);
    expect(fs.existsSync(directory)).toBe(false);
  }, 30_000);

  it("closes once when one signal to a launcher's group reaches it twice", async () => {
    const { home, directory, imagePath } = homeWithImage("parent");
    // As npm runs a package's command: in its own group, passing its signals
    // on. It waits until the server took the group's: the system delivers two
    // of a kind that wait together as one.
    const launcher = path.join(home, "launcher.cjs");
    fs.writeFileSync(
      launcher,
      `const child = require("node:child_process").spawn(process.execPath, process.argv.slice(2), { stdio: "inherit" });
const took = () => require("node:fs").readFileSync(process.env.PLEXUS_CHECK_RECORD, "utf8").includes("SIGTERM");
process.on("SIGTERM", function pass() { took() ? child.kill("SIGTERM") : setTimeout(pass, 1); });
child.on("exit", (code) => process.exit(code ?? 1));
`,
    );
    const server = serving(home, { detached: true, through: [launcher] });
    const launched = await startProbe(server.call, directory, imagePath, true);

    process.kill(-server.child.pid!, "SIGTERM");
    timers.push(setTimeout(() => process.kill(-server.child.pid!, "SIGKILL"), hostWaitMs));
    expect(await server.ended).toBe(143);
    expect(server.received().filter((what) => what === "SIGTERM")).toHaveLength(2);
    expect(launched.map(isAlive)).toEqual([false, false]);
    expect(fs.existsSync(directory)).toBe(false);
  }, 30_000);

  it("goes on closing an image still starting when a second signal comes", async () => {
    const { home, directory, imagePath } = homeWithImage("hang");
    const server = serving(home);
    void server.call("image_start", { image: "probe", display: "interactive" });
    await vi.waitFor(() => expect(childPid(imagePath)).toBeDefined(), { timeout: 10_000, interval: 20 });
    const launched = [vmPid(imagePath)!, childPid(imagePath)!];
    vms.push(...launched);

    expect(await closeWith(server, ["SIGTERM", 0], ["SIGTERM", 20])).toMatchObject({ end: 143 });
    expect(launched.map(isAlive)).toEqual([false, false]);
    expect(fs.existsSync(directory)).toBe(false);
  }, 30_000);

  it("deletes the image of a VM ended before any process list showed it", async () => {
    const { home, directory, imagePath } = homeWithImage("hang");
    const { env, blind } = ownProcessList(home);
    fs.writeFileSync(blind, "");
    const server = serving(home, { env });
    void server.call("image_start", { image: "probe", display: "interactive" });
    await vi.waitFor(() => expect(childPid(imagePath)).toBeDefined(), { timeout: 10_000, interval: 20 });
    const launched = [vmPid(imagePath)!, childPid(imagePath)!];
    vms.push(...launched);

    expect(await closeWith(server, ["SIGTERM", 0])).toMatchObject({ end: 143 });
    expect(launched.map(isAlive)).toEqual([false, false]);
    expect(fs.existsSync(directory)).toBe(false);
  }, 30_000);

  it("ends a VM launched after the signal, and deletes its image", async () => {
    const { home, directory } = homeWithImage("hang");
    const { env, slow } = ownProcessList(home);
    const server = serving(home, { env });
    fs.writeFileSync(slow, "0.3");
    void server.call("image_start", { image: "probe", display: "interactive" });
    // Taken before the start looks for a VM, and launches one.
    await vi.waitFor(() => expect(fs.existsSync(path.join(directory, "plexus", "launch.lock"))).toBe(true), { timeout: 10_000, interval: 5 });
    fs.rmSync(slow);

    expect(await closeWith(server, ["SIGTERM", 0])).toMatchObject({ end: 143 });
    expect(vmsOf(home)).toEqual([]);
    expect(fs.existsSync(directory)).toBe(false);
  }, 30_000);

  it("ends in time, its VMs gone, when neither the process list, its host nor a collector answers", async () => {
    const { home, directory, imagePath } = homeWithImage("immovable");
    const { env, slow } = ownProcessList(home);
    const collector = net.createServer(() => undefined);
    servers.push(collector);
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
    const server = serving(home, {
      env: {
        ...env,
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      },
    });
    void server.ask("subscriptions/listen", { notifications: { toolsListChanged: true } });
    const launched = await startProbe(server.call, directory, imagePath, true);
    server.child.stdout!.pause();
    // An answer that names the tool: more than the pipe holds, which a socket
    // is on Linux. Once some of it came, the server waits to write the rest.
    void server.call("x".repeat(1_000_000), {});
    await vi.waitFor(() => expect(server.child.stdout!.readableLength).toBeGreaterThan(0), { timeout: 10_000, interval: 20 });
    fs.writeFileSync(slow, "3");

    // `close` comes once the pipes ended too, which a paused one never does.
    const exited = new Promise<number | NodeJS.Signals | null>((resolve) => server.child.once("exit", (code, signal) => resolve(code ?? signal)));
    const { end, tookMs } = await closeWith({ child: server.child, ended: exited }, ["SIGTERM", 0], ["SIGTERM", 5]);
    expect(end).toBe(143);
    expect(tookMs).toBeLessThan(hostWaitMs);
    expect(launched.map(isAlive)).toEqual([false, false]);
    // Nothing said whether another VM runs it.
    expect(fs.existsSync(directory)).toBe(true);
  }, 30_000);

  it("ends at once on a SIGQUIT that follows, its VMs killed as it exits", async () => {
    const { home, directory, imagePath } = homeWithImage("immovable");
    const server = serving(home);
    const launched = await startProbe(server.call, directory, imagePath, true);

    expect(await closeWith(server, ["SIGTERM", 0], ["SIGQUIT", 50])).toMatchObject({ end: 143 });
    expect(server.received()).toEqual(["SIGTERM", "SIGQUIT", "exit 143"]);
    // The close, which was waiting for the VM to stop, went no further.
    expect(fs.existsSync(directory)).toBe(true);
    await vi.waitFor(() => expect(launched.map(isAlive)).toEqual([false, false]), { timeout: 2_000, interval: 20 });
  }, 30_000);

  it("leaves an image to keep running, whatever comes twice", async () => {
    const { home, directory, imagePath } = homeWithImage("serve", false);
    const server = serving(home);
    const launched = await startProbe(server.call, directory, imagePath, false);

    expect(await closeWith(server, ["SIGTERM", 0], ["SIGTERM", 5])).toMatchObject({ end: 143 });
    expect(launched.map(isAlive)).toEqual([true]);
    expect(fs.existsSync(imagePath)).toBe(true);
  }, 30_000);
});

// The one close Windows has: a process killed there runs nothing more.
describe("plexus mcp whose input ends", () => {
  it("ends the tree of the VM it launched, and deletes its image", async () => {
    const { home, directory, imagePath } = homeWithImage("parent");
    const server = serving(home);
    const launched = await startProbe(server.call, directory, imagePath, true);

    server.child.stdin!.end();
    expect(await server.ended).toBe(0);
    expect(launched.map(isAlive)).toEqual([false, false]);
    expect(fs.existsSync(directory)).toBe(false);
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("plexus hung up on", () => {
  it("kills the VM a create waits for, which leads a group of its own, with what it started", async () => {
    const { home, imagePath } = homeWithImage("hang", false);
    // Detached, the command leads its group, as a terminal's job does.
    const child = plexus(home, ["image", "create", "copy", "--from", "probe"], { detached: true });
    const ended = ending(child);
    const copy = path.join(storeRoot(home), "S-copy", "S-copy.image");
    await vi.waitFor(() => expect(childPid(copy)).toBeDefined(), { timeout: 10_000, interval: 20 });
    const launched = [vmPid(copy)!, childPid(copy)!];
    vms.push(...launched);
    expect(childPid(imagePath)).toBeUndefined();

    process.kill(-child.pid!, "SIGHUP");
    expect(await ended).toBe(129);
    await vi.waitFor(() => expect(launched.map(isAlive)).toEqual([false, false]), { timeout: 2_000, interval: 20 });
  }, 30_000);
});
