#!/usr/bin/env node
/**
 * Writes the tools of the MCP release that PLexus pins, as an image that holds
 * it lists them, into `packages/plexus/src/config/pharoMcpTools.ts`. `plexus
 * mcp` lists them while no image runs, to the hosts that search their tools.
 *
 *   npm run update:tool-list -- [--check] [--home <dir>]
 *
 * --check   writes nothing, and fails when the file is not what it would write
 * --home    where the image is made, and what it downloads is kept: a directory
 *           of its own, deleted at the end, unless given
 *
 * Run it when the pin moves, as the workflow that moves it does: the tests fail
 * until the file is of the pinned release. It builds PLexus first, creates one
 * image from the current stable Pharo, and deletes it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { defaultPharoMcpVersion, Images, listTools } from "../packages/plexus/dist/index.js";

/**
 * The hosts that may search their tools, as `clientInfo` names them, each with
 * its first release that does. MCP decides it: a host is written only when the
 * image lists it more than it lists a host it does not know.
 */
const candidates = [{ name: "claude-code" }, { name: "antigravity-client" }, { name: "codex-mcp-client", from: "0.142.2" }];

const { values: options } = parseArgs({ options: { check: { type: "boolean", default: false }, home: { type: "string" } } });
const file = fileURLToPath(new URL("../packages/plexus/src/config/pharoMcpTools.ts", import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "plexus-"));
// The MCP server reads the user's choice of tools there, which is not the release's.
process.env.XDG_CONFIG_HOME = path.join(scratch, "config");
const images = new Images({ home: options.home ?? path.join(scratch, "home"), scope: `tools_${process.pid}` });
const image = "tools";
try {
  await images.create(image, { disposable: true });
  const { endpoint } = await images.start(image);
  const listed = (name, version) => listTools(endpoint, { client: { name, version } });
  const names = (tools) => tools.map((tool) => tool.name).sort();
  const unknown = await listed("plexus-tool-list", "1.0.0");
  const hosts = [];
  let tools;
  for (const { name, from } of candidates) {
    const its = await listed(name, from ?? "1.0.0");
    if (its.length <= unknown.length || (tools !== undefined && !isDeepStrictEqual(its, tools))) {
      console.warn(`${name} is left out: MCP ${defaultPharoMcpVersion} does not list it every tool.`);
      continue;
    }
    tools = its;
    const always = from === undefined || isDeepStrictEqual(names(await listed(name, "0.0.0")), names(its));
    hosts.push(always ? { name } : { name, from });
  }
  if (tools === undefined) {
    throw new Error(`MCP ${defaultPharoMcpVersion} lists every tool to no host that this script knows.`);
  }
  const text = `// Made by scripts/update-tool-list.mjs from an image: run it, and do not edit this.
import type { ReleaseTools } from "../mcp/releaseTools.js";

export const pharoMcpTools: ReleaseTools = ${JSON.stringify({ version: defaultPharoMcpVersion, hosts, tools }, null, 2)};
`;
  if (!options.check) {
    fs.writeFileSync(file, text);
    console.log(`${tools.length} tools of MCP ${defaultPharoMcpVersion}, for ${hosts.map(({ name }) => name).join(", ")}`);
  } else if (!fs.existsSync(file) || fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== text) {
    const made = path.join(os.tmpdir(), "pharoMcpTools.ts");
    fs.writeFileSync(made, text);
    console.error(`The tool list is not the one of MCP ${defaultPharoMcpVersion}: run npm run update:tool-list. This run made ${made}.`);
    process.exitCode = 1;
  } else {
    console.log(`The ${tools.length} tools are those of MCP ${defaultPharoMcpVersion}.`);
  }
} finally {
  // Disposable: a stop deletes it.
  await images.stop(image).catch((error) => console.error(error.message));
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
