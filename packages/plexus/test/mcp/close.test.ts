import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { storeRoot } from "../../src/home.js";
import { childPid, type FakeVmBehaviour, installFakeVm, isAlive, vmPid, writeFakeImage } from "../support/fakeVm.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const directories: string[] = [];
const children: ChildProcess[] = [];
const timers: NodeJS.Timeout[] = [];
/** The processes a test saw, killed after it should it leave one running. */
const vms: number[] = [];
afterEach(() => {
  timers.splice(0).forEach(clearTimeout);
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
  // A create prepares its image headless.
  installFakeVm(path.join(home, "profiles", "vms", "140-x64"), { headless: true });
  return { home, directory, imagePath };
}

/** `plexus` run with `args` on `home`, which joins no telemetry study. */
function plexus(home: string, args: string[], options: { detached?: boolean } = {}): ChildProcess {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_") && key !== "PLEXUS_TELEMETRY"));
  const child = spawn(process.execPath, [cli, ...args, "--home", home, "--scope", "S"], {
    env: { ...env, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home },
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
function serving(home: string) {
  const child = plexus(home, ["mcp"]);
  const answered = new Map<number, (text: string) => void>();
  let buffer = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)) as { id?: number; result?: { content: Array<{ text: string }> } };
      buffer = buffer.slice(end + 1);
      if (message.id !== undefined) answered.get(message.id)?.(message.result?.content[0]?.text ?? "");
    }
  });
  let id = 0;
  const call = (name: string, args: Record<string, unknown>) =>
    new Promise<string>((resolve) => {
      id += 1;
      answered.set(id, resolve);
      const meta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      };
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: meta } })}\n`);
    });
  return { child, call, ended: ending(child) };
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
