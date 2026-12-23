import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { plexusVersion } from "../src/version.js";

const start = fileURLToPath(new URL("../dist/start.cjs", import.meta.url));
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** `plexus` on this Node, which says it is `version`, with `npmNode` as the Node npm runs on. */
function plexus(version: string, npmNode: string | undefined, args: string[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "plexus-start-"));
  directories.push(home);
  const says = path.join(home, "says.cjs");
  fs.writeFileSync(says, `Object.defineProperty(process, "version", { value: ${JSON.stringify(version)} });`);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OTEL_|PLEXUS_|npm_node_execpath$)/i.test(key)),
  );
  // Only the first process loads `says.cjs`: one it starts has its true version.
  const child = spawn(process.execPath, ["--require", says, start, ...args], {
    env: { ...env, PLEXUS_HOME: home, XDG_CONFIG_HOME: home, ...(npmNode && { npm_node_execpath: npmNode }) },
    stdio: "pipe",
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const ended = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, stdout, stderr })),
  );
  return { child, ended };
}

const tooOld = /^PLexus needs Node\.js [\d.]+ or later, and .+ is v16\.20\.2\.\n/;

describe("plexus started on a Node too old for it", () => {
  it("runs on the Node npm runs on", async () => {
    const { code, stdout, stderr } = await plexus("v16.20.2", process.execPath, ["--version"]).ended;
    expect({ code, stdout: stdout.trim(), stderr }).toEqual({ code: 0, stdout: plexusVersion, stderr: "" });
  });

  it("ends with the code of the command", async () => {
    const { code, stderr } = await plexus("v16.20.2", process.execPath, ["no-such-command"]).ended;
    expect(code).not.toBe(0);
    expect(stderr).not.toMatch(tooOld);
  });

  it("serves MCP until its host closes the input", async () => {
    const { child, ended } = plexus("v16.20.2", process.execPath, ["mcp"]);
    const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params })}\n`);
    await new Promise((resolve) => child.stdout.once("data", resolve));
    child.stdin.end();
    const { code, stdout, stderr } = await ended;
    expect(JSON.parse(stdout).result.serverInfo.name).toBe("plexus");
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  });

  // Windows has no signal that a process could close on.
  it.skipIf(process.platform === "win32")("passes a signal on", async () => {
    const { child, ended } = plexus("v16.20.2", process.execPath, ["mcp"]);
    const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params })}\n`);
    await new Promise((resolve) => child.stdout.once("data", resolve));
    child.kill("SIGTERM");
    expect((await ended).code).toBe(143);
  });

  it("says which Node it needs when npm names none that is new enough", async () => {
    for (const npmNode of [undefined, path.join(os.tmpdir(), "no-such-node")]) {
      const { stderr } = await plexus("v16.20.2", npmNode, ["--version"]).ended;
      expect(stderr).toMatch(tooOld);
    }
  });
});

describe("plexus started on a Node it supports", () => {
  it("stays on it, whatever npm names", async () => {
    const { code, stdout, stderr } = await plexus(process.version, path.join(os.tmpdir(), "no-such-node"), ["--version"]).ended;
    expect({ code, stdout: stdout.trim(), stderr }).toEqual({ code: 0, stdout: plexusVersion, stderr: "" });
  });
});

describe("the file plexus starts with", () => {
  it("holds nothing that a Node far too old cannot read", () => {
    const text = fs.readFileSync(start, "utf8").replace(/^ *\/\/.*$/gm, "");
    expect(text).not.toMatch(/node:|\bimport\b|\bawait\b|\?\?|\?\.|\.\.\./);
  });
});
