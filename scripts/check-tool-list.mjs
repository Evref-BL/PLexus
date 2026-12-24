#!/usr/bin/env node
/**
 * Asks a real `plexus mcp` for its tools after each thing that can change
 * them, as an agent host does, and calls every tool it lists. It speaks MCP
 * itself, with none of PLexus's code.
 *
 *   npm run build
 *   node scripts/check-tool-list.mjs --home <dir>
 *     [--cli <start.cjs>]   what to start: this checkout's build unless given
 *     [--host <name>]       the host it says it is, which can change what an image lists;
 *                           as claude-code, it also resumes a session in another server
 *     [--template <name>]   what the images are created from
 *
 * It says, for each step, how many tools the images add, the bytes of the
 * answer to `tools/list`, whether that answer is the one before, and how the
 * listed tools answered. It fails when:
 *
 * - the tools of the images leave the list as the last image stops, dies or
 *   is deleted, or are listed to a session before any image ran;
 * - a tool that is listed answers a call with nothing, or, while no image
 *   runs, with something that does not name `image_start` or `image_create`.
 *
 * A call gives a tool no argument it requires, or one it does not have, so
 * that the image refuses it and nothing runs. The images are in a scope of
 * their own, and are deleted at the end. Give it a home of its own; the first
 * run of a template there downloads it.
 */
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
  options: {
    home: { type: "string" },
    cli: { type: "string" },
    host: { type: "string", default: "check-tool-list" },
    template: { type: "string" },
  },
});
if (options.home === undefined) {
  console.error("Usage: node scripts/check-tool-list.mjs --home <dir>; see the top of this file.");
  process.exit(2);
}
const home = path.resolve(options.home);
const cli = path.resolve(options.cli ?? fileURLToPath(new URL("../packages/plexus/dist/start.cjs", import.meta.url)));
const scope = `plexus_list_${process.pid}`;
const template = options.template === undefined ? {} : { template: options.template };

/** A host's connection to a server of its own, which lists the tools again only when asked to here. */
async function connect(session) {
  const server = spawn(process.execPath, [cli, "mcp", "--scope", scope], {
    env: { ...process.env, PLEXUS_HOME: home, CLAUDE_CODE_SESSION_ID: `${scope} ${session}` },
    stdio: ["pipe", "pipe", "inherit"],
  });
  /** @type {Map<number, { answer: (message: any) => void, fail: (error: Error) => void }>} */
  const waiting = new Map();
  let ended = "";
  server.once("exit", (code, signal) => {
    ended = `The server ended: ${signal ?? `exit ${code}`}`;
    for (const { fail } of waiting.values()) fail(new Error(ended));
  });
  const client = { notices: 0, instructions: "", lastList: "", request, call, list, close };
  let id = 0;
  readline.createInterface({ input: server.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method === "notifications/tools/list_changed") client.notices += 1;
    if (message.method === undefined) waiting.get(message.id)?.answer(message);
  });
  function send(message) {
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }
  /** @returns {Promise<any>} */
  function request(method, params = {}) {
    id += 1;
    const asked = id;
    return new Promise((resolve, reject) => {
      if (ended !== "") throw new Error(ended);
      const timer = setTimeout(() => settle(reject)(new Error(`No answer to ${method} ${JSON.stringify(params)}`)), 120_000);
      const settle = (how) => (value) => {
        clearTimeout(timer);
        waiting.delete(asked);
        how(value);
      };
      waiting.set(asked, { answer: settle(resolve), fail: settle(reject) });
      send({ id: asked, method, params });
    });
  }
  async function call(name, args) {
    const { result, error } = await request("tools/call", { name, arguments: args });
    const said = (result?.content ?? []).map((each) => each.text ?? each.type).join("\n");
    return { failed: error !== undefined || result.isError === true, said: error?.message ?? said };
  }
  async function list() {
    return (await request("tools/list")).result.tools;
  }
  async function close() {
    const ended = new Promise((resolve) => server.once("exit", resolve));
    server.stdin.end();
    await ended;
  }
  const { result } = await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: options.host, version: "1" },
  });
  client.instructions = result.instructions;
  send({ method: "notifications/initialized" });
  return client;
}

/** @type {string[]} */
const problems = [];
const bytes = (text) => Buffer.byteLength(text);

/**
 * Lists the tools and calls each of the images'.
 * @param {string} what
 * @param {any} client
 * @param {{ expected: boolean, runs?: string }} state   whether the images' tools must be listed, and the image to call, when one runs
 */
async function step(what, client, { expected, runs }) {
  const problem = (text) => problems.push(`${what}: ${text}`);
  const tools = await client.list();
  const text = JSON.stringify(tools);
  const same = text === client.lastList;
  client.lastList = text;
  const own = tools.filter((tool) => tool.name.startsWith("image_"));
  const theirs = tools.filter((tool) => !tool.name.startsWith("image_"));
  if (own.length !== 6) problem(`${own.length} tools of PLexus's own`);
  if (theirs.length > 0 !== expected) problem(expected ? "the images' tools are not listed" : "the images' tools are listed");
  let refused = 0;
  let answered = 0;
  const calls = theirs.map((tool, index) => {
    const required = (tool.inputSchema.required ?? []).filter((name) => name !== "image");
    const args = required.length > 0 ? {} : { "no-such-argument": true };
    // While none runs, every other call names no image.
    return { tool, args: runs === undefined && index % 2 === 0 ? args : { ...args, image: runs ?? "one" } };
  });
  let example = "";
  // An image takes one call at a time here. A call that finds none running
  // looks at the system's processes, which is slow: a few of those go at once.
  const left = [...calls];
  const callThoseLeft = async () => {
    for (let next = left.shift(); next !== undefined; next = left.shift()) {
      const { tool, args } = next;
      const { failed, said } = await client.call(tool.name, args);
      if (failed) refused += 1;
      else answered += 1;
      if (said.trim() === "") problem(`${tool.name} answered nothing`);
      if (runs === undefined && !(failed && /image_start|image_create/.test(said))) problem(`${tool.name} answered: ${said}`);
      if (runs !== undefined && /not running|No image/.test(said)) problem(`${tool.name} answered: ${said}`);
      example = said;
    }
  };
  await Promise.all(Array.from({ length: runs === undefined ? 4 : 1 }, callThoseLeft));
  console.log(
    [what.padEnd(34), String(theirs.length).padStart(3), String(bytes(text)).padStart(7), (same ? "same" : "changed").padEnd(8),
      String(client.notices).padStart(3), `${answered} answered, ${refused} refused`,
      runs === undefined && calls.length > 0 ? `as: ${example.split("\n")[0]}` : ""].join("  "),
  );
  client.notices = 0;
}

/** Calls one of the image tools, which must succeed. */
async function does(client, name, args) {
  const { failed, said } = await client.call(name, args);
  if (failed) throw new Error(`${name} ${JSON.stringify(args)}: ${said}`);
  return said;
}

const a = await connect("first");
const b = await connect("second");
try {
  console.log(`instructions: ${bytes(a.instructions)} bytes`);
  console.log("step                                images' tools, bytes of the list, list, notices, calls");
  await step("no image", a, { expected: false });
  await does(a, "image_create", { image: "one", ...template });
  await step("first start", a, { expected: true, runs: "one" });
  await does(a, "image_create", { image: "two", ...template });
  await step("second start", a, { expected: true, runs: "two" });
  await does(a, "image_stop", { image: "two" });
  await step("one stop", a, { expected: true, runs: "one" });
  await does(a, "image_stop", { image: "one", save: true });
  await step("last stop", a, { expected: true });
  await does(a, "image_start", { image: "one" });
  await step("start again", a, { expected: true, runs: "one" });

  // Another server of the project: it is told of nothing the first one does.
  await step("other client, one runs", b, { expected: true, runs: "one" });
  await does(a, "image_stop", { image: "one" });
  await step("other client, stopped by the first", b, { expected: true });
  await does(b, "image_start", { image: "one" });
  await step("first client, started by the other", a, { expected: true, runs: "one" });

  // Only the command says the pid of the VM, which this check started.
  const listed = execFileSync(process.execPath, [cli, "image", "list", "one", "--scope", scope], {
    env: { ...process.env, PLEXUS_HOME: home },
    encoding: "utf8",
  });
  process.kill(JSON.parse(listed)[0].pids[0], "SIGKILL");
  while (/ is running/.test(await does(a, "image_list", { image: "one" }))) await new Promise((resolve) => setTimeout(resolve, 100));
  await step("its VM died", a, { expected: true });
  await does(a, "image_delete", { image: ["one", "two"] });
  await step("both deleted", a, { expected: true });
  if (options.host === "claude-code") {
    for (const [session, expected] of /** @type {const} */ ([["first", true], ["third", false]])) {
      const next = await connect(session);
      await step(expected ? "first session resumed" : "a new session", next, { expected });
      await next.close();
    }
  }
} finally {
  for (const image of ["one", "two"]) await a.call("image_delete", { image, stop: true });
  await Promise.all([a.close(), b.close()]);
}
for (const problem of problems.slice(0, 20)) console.error(problem);
console.log(problems.length === 0 ? "ok" : `${problems.length} problems`);
process.exitCode = problems.length === 0 ? 0 : 1;
