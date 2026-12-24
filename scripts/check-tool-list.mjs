#!/usr/bin/env node
/**
 * Asks a real `plexus mcp` for its tools after each thing that can change
 * them, as an agent host does, and calls every tool it lists. It speaks MCP
 * itself, with none of PLexus's code.
 *
 *   npm run build
 *   node scripts/check-tool-list.mjs --home <dir>
 *     [--cli <start.cjs>]   what to start: this checkout's build unless given
 *     [--host <name>]       the host it says it is, which can change what is listed:
 *                           claude-code searches its tools, and the one it is by default does not
 *     [--template <name>]   what the images are created from
 *
 * It says, for each step, how many tools the images add, the bytes of the
 * answer to `tools/list`, whether that answer is the one before, and how the
 * listed tools answered. It fails when:
 *
 * - one of PLexus's own tools is not listed under its name, or a tool is
 *   listed that neither PLexus nor the image has;
 * - the tools of the image that runs are not listed as the image itself, asked
 *   by this check, lists them, with `image` beside their arguments;
 * - while none runs, before the first start, after the last stop or in
 *   another session, a host that searches its tools is not listed the same, or
 *   any other host is listed one of them;
 * - the server tells of a change when the list is the one before, or tells of
 *   none when what the host did there changed it;
 * - a tool that is listed answers a call with nothing, or, while no image
 *   runs, one of an image answers with something that does not name
 *   `image_start` or `image_create`.
 *
 * `image_list` and `image_templates` are called for their answer. A call gives
 * any other tool no argument it requires, or one it does not have, so that it
 * is refused and nothing runs. The images are in a project of their own, a
 * directory in the home, and are deleted at the end. Give it a home of its
 * own; the first run of a template there downloads it.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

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
const project = path.join(home, `list-${process.pid}`);
const template = options.template === undefined ? {} : { template: options.template };
const clientInfo = { name: options.host, version: "1" };

/** PLexus's own tools. */
const ownNames = ["image_templates", "image_list", "image_create", "image_start", "image_stop", "image_delete"];

/**
 * A host's connection to a server of its own, which lists the tools again only
 * when asked to here. The server is given the project, unless it `learns` it.
 */
async function connect(session, learns = false) {
  const server = spawn(process.execPath, [cli, "mcp", ...(learns ? [] : ["--project", project])], {
    env: { ...process.env, PLEXUS_HOME: home, CLAUDE_CODE_SESSION_ID: `${project} ${session}` },
    stdio: ["pipe", "pipe", "inherit"],
  });
  /** @type {Map<number, { answer: (message: any) => void, fail: (error: Error) => void }>} */
  const waiting = new Map();
  let ended = "";
  server.once("exit", (code, signal) => {
    ended = `The server ended: ${signal ?? `exit ${code}`}`;
    for (const { fail } of waiting.values()) fail(new Error(ended));
  });
  const client = { notices: 0, acted: false, instructions: "", lastList: "", theirs: [], learns, request, call, list, close };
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
      const fail = (error) => settle(reject)(new Error(`${error.message}, while it answered ${method} ${JSON.stringify(params)}`));
      waiting.set(asked, { answer: settle(resolve), fail });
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
    if (ended !== "") return;
    const closed = new Promise((resolve) => server.once("exit", resolve));
    server.stdin.end();
    await closed;
  }
  const { result } = await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo,
  });
  client.instructions = result.instructions;
  send({ method: "notifications/initialized" });
  return client;
}

/** @type {string[]} */
const problems = [];
const bytes = (text) => Buffer.byteLength(text);

/** What the command says of an image: where it answers, and the pid of its VM, which this check started. */
function imageRow(image) {
  const listed = execFileSync(process.execPath, [cli, "image", "list", image, "--project", project], {
    env: { ...process.env, PLEXUS_HOME: home },
    encoding: "utf8",
  });
  return JSON.parse(listed)[0];
}

/** The tools an image itself lists to a host, this one unless named, asked for without PLexus. */
async function toolsOf(image, host = options.host) {
  const version = "2026-07-28";
  const meta = { protocolVersion: version, clientInfo: { ...clientInfo, name: host }, clientCapabilities: {} };
  const _meta = Object.fromEntries(Object.entries(meta).map(([key, value]) => [`io.modelcontextprotocol/${key}`, value]));
  const response = await fetch(imageRow(image).endpoint.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": version,
      "Mcp-Method": "tools/list",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta } }),
  });
  const text = await response.text();
  const { result } = JSON.parse(/^data: ?(.*)$/m.exec(text)?.[1] ?? text);
  return result.tools;
}

/** A tool without `image`, which PLexus adds to its arguments. */
function withoutImage({ inputSchema, ...tool }) {
  const { image: _image, ...properties } = inputSchema.properties ?? {};
  return { ...tool, inputSchema: { ...inputSchema, properties, required: (inputSchema.required ?? []).filter((name) => name !== "image") } };
}

/**
 * Lists the tools, compares them with those there must be, and calls each.
 * @param {string} what
 * @param {any} client
 * @param {string[]} runs   the images that run, the first of which takes the calls
 */
async function step(what, client, runs = []) {
  const problem = (text) => problems.push(`${what}: ${text}`);
  const tools = await client.list();
  const text = JSON.stringify(tools);
  const same = text === client.lastList;
  client.lastList = text;
  const theirs = tools.filter((tool) => !ownNames.includes(tool.name));
  client.theirs = theirs;
  for (const name of ownNames) {
    const count = tools.filter((tool) => tool.name === name).length;
    if (count !== 1) problem(`${name} is listed ${count} times`);
  }
  const expected = runs.length === 0 ? listedAlways : (await toolsOf(runs[0])).map(withoutImage);
  const compared = theirs.map(withoutImage);
  if (runs.length > 0 && expected.length === 0) problem(`${runs[0]} itself lists no tool`);
  const problemOf = (found, saying) => {
    if (found.length > 0) problem(`${found.length} tools ${saying}: ${found.map(({ name }) => name).join(", ")}`);
  };
  const listedAs = ({ name }) => compared.filter((tool) => tool.name === name);
  problemOf(expected.filter((tool) => listedAs(tool).length === 0), "of the images are not listed");
  problemOf(expected.filter((tool) => listedAs(tool).length > 1), "of the images are listed twice");
  problemOf(expected.filter((tool) => listedAs(tool).length === 1 && !isDeepStrictEqual(listedAs(tool)[0], tool)), "of the images are listed with another definition");
  problemOf(theirs.filter(({ name }) => !expected.some((tool) => tool.name === name)), "are listed that neither PLexus nor an image has");
  problemOf(theirs.filter(({ inputSchema }) => inputSchema.properties?.image === undefined), "of the images take no image");
  problemOf(theirs.filter(({ inputSchema }) => (inputSchema.required ?? []).includes("image") !== runs.length > 1), `require image wrongly while ${runs.length} run`);
  if (same && client.notices > 0) problem("the host was told of a change, and the list is the one before");
  if (!same && client.acted && client.notices === 0) problem("the host was told of no change, and the list is another");

  let refused = 0;
  let answered = 0;
  let example = "";
  const none = { "no-such-argument": true };
  const calls = tools.map((tool, index) => {
    const own = ownNames.includes(tool.name);
    const required = (tool.inputSchema.required ?? []).filter((name) => name !== "image");
    if (own) return { name: tool.name, own, args: /_list$|_templates$/.test(tool.name) ? {} : none };
    const args = required.length > 0 ? {} : none;
    // While none runs, every other call names no image.
    return { name: tool.name, own, args: runs.length === 0 && index % 2 === 0 ? args : { ...args, image: runs[0] ?? "one" } };
  });
  // An image takes one call at a time here. A call that finds none running
  // looks at the system's processes, which is slow: a few of those go at once.
  const left = [...calls];
  const callThoseLeft = async () => {
    for (let next = left.shift(); next !== undefined; next = left.shift()) {
      const { name, own, args } = next;
      const { failed, said } = await client.call(name, args);
      if (failed) refused += 1;
      else answered += 1;
      const wrongly = `${name} answered: ${said}`;
      if (said.trim() === "") problem(`${name} answered nothing`);
      else if (client.learns) {
        // It asks for the project, by its argument.
        if (!(failed && /\bproject\b/.test(said))) problem(wrongly);
      } else if (own) {
        if (args === none ? !(failed && said.includes(`Invalid arguments for ${name}`)) : failed) problem(wrongly);
      } else if (runs.length === 0) {
        if (!(failed && /image_start|image_create/.test(said))) problem(wrongly);
        example = said;
      } else if (/not running|No image|no tool/i.test(said)) problem(wrongly);
    }
  };
  await Promise.all(Array.from({ length: runs.length === 0 ? 4 : 1 }, callThoseLeft));
  console.log(
    [what.padEnd(34), String(theirs.length).padStart(3), String(bytes(text)).padStart(7), (same ? "same" : "changed").padEnd(8),
      String(client.notices).padStart(3), `${answered} answered, ${refused} refused`,
      example === "" ? "" : `as: ${example.split("\n")[0]}`].join("  "),
  );
  client.notices = 0;
  client.acted = false;
}

/** Calls one of the image tools, which must succeed. */
async function does(client, name, args) {
  const { failed, said } = await client.call(name, args);
  if (failed) throw new Error(`${name} ${JSON.stringify(args)}: ${said}`);
  if (name !== "image_list") client.acted = true;
  return said;
}

/** The images' tools that must be listed while none runs, once an image said them. */
let listedAlways = [];

/** Lists the tools as a host does when it is told of a change, with no check of them. */
async function listsAgain(client) {
  client.lastList = JSON.stringify(await client.list());
  client.notices = 0;
  client.acted = false;
}

fs.mkdirSync(project, { recursive: true });
const a = await connect("first");
const b = await connect("second");
try {
  console.log(`instructions: ${bytes(a.instructions)} bytes`);
  console.log("step                                images' tools, bytes of the list, list, notices, calls");
  // An image must say first what is listed without one. It is asked by another
  // server, and gone before the first step.
  await does(b, "image_create", { image: "two", ...template });
  const its = await toolsOf("two");
  // An image lists a host that searches its tools more of them.
  if (its.length > (await toolsOf("two", "a host nobody knows")).length) listedAlways = its.map(withoutImage);
  console.log(`${options.host} ${listedAlways.length > 0 ? "searches" : "does not search"} its tools`);
  await does(b, "image_stop", { image: "two", save: true });
  await step("no image runs", a);
  await does(a, "image_create", { image: "one", ...template });
  await step("first start", a, ["one"]);
  await does(a, "image_start", { image: "two" });
  await step("second start", a, ["two", "one"]);
  await does(a, "image_stop", { image: "two" });
  await step("one stop", a, ["one"]);
  await does(a, "image_stop", { image: "one", save: true });
  await step("last stop", a);
  await does(a, "image_start", { image: "one" });
  await step("start again", a, ["one"]);

  // Another server of the project: it is told of nothing the first one does.
  await listsAgain(b);
  await step("other client, one runs", b, ["one"]);
  const learning = await connect("learned", true);
  await does(learning, "image_list", { project });
  const learned = (await learning.list()).filter((tool) => !ownNames.includes(tool.name));
  if (!isDeepStrictEqual(learned, b.theirs)) problems.push("a server that learned the project lists other tools");
  await learning.close();
  await does(a, "image_stop", { image: "one" });
  await listsAgain(a);
  await step("other client, stopped by the first", b);
  await does(b, "image_start", { image: "one" });
  await step("first client, started by the other", a, ["one"]);

  process.kill(imageRow("one").pids[0], "SIGKILL");
  while (/ is running/.test(await does(a, "image_list", { image: "one" }))) await new Promise((resolve) => setTimeout(resolve, 100));
  await step("its VM died", a);
  await does(a, "image_delete", { image: ["one", "two"] });
  await step("both deleted", a);
  // As a session resumed, forked or cleared: each has a server of its own.
  const next = await connect("third");
  await step("another session", next);
  await next.close();
  const unknown = await connect("fourth", true);
  await step("another, no project known yet", unknown);
  await unknown.close();
} catch (error) {
  problems.push(error.message);
} finally {
  await Promise.all([a.close(), b.close()]);
  // Another server deletes them, since one of those above may have ended.
  const last = await connect("last");
  for (const image of ["one", "two"]) await last.call("image_delete", { image, stop: true });
  await last.close();
  fs.rmdirSync(project);
}
for (const problem of problems) console.error(problem);
console.log(problems.length === 0 ? "ok" : `${problems.length} problems`);
process.exitCode = problems.length === 0 ? 0 : 1;
