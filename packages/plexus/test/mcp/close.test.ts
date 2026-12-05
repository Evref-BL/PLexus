import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { storeRoot } from "../../src/home.js";
import { installFakeVm, isAlive, writeFakeImage } from "../support/fakeVm.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const directories: string[] = [];
const children: ChildProcess[] = [];
/** The VMs a test saw, killed after it should it leave one running. */
const vms: number[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const pid of vms.splice(0)) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** A home whose scope `S` holds disposable image probe, which the fake VM runs and serves. */
function homeWithDisposableImage(): { home: string; directory: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "plexus-mcp-close-"));
  directories.push(home);
  const directory = path.join(storeRoot(home), "S-probe");
  writeFakeImage(path.join(directory, "S-probe.image"), "serve");
  fs.writeFileSync(path.join(directory, "S-probe.changes"), "");
  fs.writeFileSync(path.join(directory, "pharo.version"), "140");
  fs.mkdirSync(path.join(directory, "plexus"));
  fs.writeFileSync(path.join(directory, "plexus", "created.properties"), "disposable=true\n");
  installFakeVm(path.join(home, "profiles", "vms", "140-x64"));
  return { home, directory };
}

/** `plexus mcp` in scope `S` of `home`, and a 2026-07-28 host calling its tools. */
function serving(home: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_") && key !== "PLEXUS_TELEMETRY"));
  const child = spawn(process.execPath, [cli, "mcp", "--home", home, "--scope", "S"], {
    env: { ...env, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home },
    stdio: ["pipe", "pipe", "ignore"],
  });
  children.push(child);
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
  const ended = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  return { child, call, ended };
}

describe("plexus mcp sent a signal", () => {
  // Windows has no signal to handle: killing a process there ends it outright.
  it.skipIf(process.platform === "win32")("stops the disposable image it started before it ends", async () => {
    const { home, directory } = homeWithDisposableImage();
    const { child, call, ended } = serving(home);

    expect(await call("image_start", { image: "probe", display: "interactive" })).toContain("probe");
    const vm = Number(/pid=(\d+)/.exec(fs.readFileSync(path.join(directory, "plexus", "endpoint.properties"), "utf8"))![1]);
    vms.push(vm);
    expect(isAlive(vm)).toBe(true);

    child.kill("SIGTERM");
    expect(await ended).toBe(143);
    expect(isAlive(vm)).toBe(false);
    expect(fs.existsSync(directory)).toBe(false);
  }, 30_000);
});
