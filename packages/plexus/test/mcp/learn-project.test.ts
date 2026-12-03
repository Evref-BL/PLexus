import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as texts from "../../src/answers/texts.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const directories: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function temporary(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

/** `plexus mcp` given no project nor scope, answering each request it is sent. */
function serving(): (id: number, params: object) => Promise<Record<string, unknown>> {
  const home = temporary("plexus-mcp-home-");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_") && !key.startsWith("PLEXUS_")),
  );
  const child = spawn(process.execPath, [cli, "mcp", "--home", home], {
    env: { ...env, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home },
    stdio: ["pipe", "pipe", "ignore"],
  });
  children.push(child);
  let buffer = "";
  const answered = new Map<number, (message: Record<string, unknown>) => void>();
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)) as { id?: number };
      buffer = buffer.slice(end + 1);
      if (message.id !== undefined) answered.get(message.id)?.(message);
    }
  });
  return (id, params) =>
    new Promise((resolve) => {
      answered.set(id, resolve);
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params })}\n`);
    });
}

/** The `_meta` of a 2026-07-28 request from a host declaring `capabilities`. */
function modernMeta(capabilities: object) {
  return {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "Visual Studio Code", version: "1.120.0" },
    "io.modelcontextprotocol/clientCapabilities": capabilities,
  };
}

describe("plexus mcp learning its project from a 2026-07-28 host", () => {
  it("asks for the host's roots in the call's answer, and takes the project from the call that comes again", async () => {
    const project = path.join(temporary("plexus-learn-"), "HelloWorld");
    fs.mkdirSync(project);
    const send = serving();
    const _meta = modernMeta({ roots: {} });

    const asked = await send(1, { name: "image_list", arguments: {}, _meta });
    expect(asked.result).toMatchObject({ resultType: "input_required", inputRequests: { roots: { method: "roots/list" } } });

    const again = await send(2, {
      name: "image_list",
      arguments: {},
      _meta,
      inputResponses: { roots: { roots: [{ uri: pathToFileURL(project).href }] } },
    });
    expect(again.result).toMatchObject({ content: [{ type: "text", text: texts.noImages() }] });
    expect((again.result as { isError?: boolean }).isError).toBeUndefined();
  }, 30_000);

  it("asks for the project in the call when the host declares no roots", async () => {
    const project = path.join(temporary("plexus-learn-"), "HelloWorld");
    fs.mkdirSync(project);
    const send = serving();
    const _meta = modernMeta({});

    const refused = await send(1, { name: "image_list", arguments: {}, _meta });
    expect(refused.result).toMatchObject({ content: [{ type: "text", text: texts.noProject() }], isError: true });
    const listed = await send(2, { name: "image_list", arguments: { project }, _meta });
    expect(listed.result).toMatchObject({ content: [{ type: "text", text: texts.noImages() }] });
  }, 30_000);
});
