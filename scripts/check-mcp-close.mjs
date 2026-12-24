#!/usr/bin/env node
/**
 * Closes a real `plexus mcp` as a host does, again and again, and says what is
 * left: the VMs of its disposable images, what they started, and their
 * directories. It looks from outside, at the system's processes and at the
 * files, and never asks PLexus. POSIX only: it needs process groups and `ps`.
 *
 *   npm run build
 *   node scripts/check-mcp-close.mjs --home <dir> [--runs 20]
 *     [--cli <cli.js> | --npx <package or tarball>]   what to start: this checkout's build unless given
 *     [--close group|eof|term|eof-term|two|escalate|quit|kill]   what the host does, below
 *     [--gap <ms>]          from what reaches the server first to the second signal (100)
 *     [--image ready|starting|stuck|child]   the image's state then (ready)
 *     [--template <name>]   what the image is created from
 *     [--projects]          one server for two sessions, each with a project and an image
 *     [--replaced]          another server replaced the image under its name first
 *     [--json <file>]       each run, one JSON line
 *
 * - `group`: closes its input and sends one SIGTERM to the process group the
 *   server's launcher leads, as Codex does. Through npx, two reach the server:
 *   the group's, and the one npm passes on.
 * - `eof`, `term`, `eof-term`: the end of its input, one SIGTERM to the
 *   server, or both.
 * - `two`: two SIGTERM to the server; `escalate`: SIGINT then SIGTERM, as
 *   Claude Code sends; `quit`: SIGTERM then SIGQUIT.
 * - `kill`: SIGKILL to the group. Nothing can clean up after it, so what is
 *   left shows that the check sees it.
 *
 * A run in which the server ended before all of that reached it is counted as
 * `notTried`, and fails the check: a second signal needs a gap shorter than
 * the close. A `group` close with `--replaced` is not: with no VM left to end,
 * the server may end on the end of its input alone.
 *
 * Another server runs beside, with an image to keep and a disposable one of
 * its own: each must keep its VM and what it holds. It signals only processes
 * it started, by pid. What a run left of the images it made is ended and
 * deleted before the next; nothing else in the home is touched. Give it a home
 * of its own; the first run of a template there downloads it.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
  options: {
    home: { type: "string" },
    runs: { type: "string", default: "20" },
    cli: { type: "string" },
    npx: { type: "string" },
    close: { type: "string", default: "group" },
    gap: { type: "string", default: "100" },
    image: { type: "string", default: "ready" },
    template: { type: "string" },
    projects: { type: "boolean", default: false },
    replaced: { type: "boolean", default: false },
    json: { type: "string" },
  },
});
if (options.home === undefined || process.platform === "win32") {
  console.error("Usage: node scripts/check-mcp-close.mjs --home <dir>, on Linux or macOS; see the top of this file.");
  process.exit(2);
}
const home = path.resolve(options.home);
const checkoutCli = fileURLToPath(new URL("../packages/plexus/dist/cli.js", import.meta.url));
const cli = path.resolve(options.cli ?? checkoutCli);
const scope = `plexus_check_${process.pid}`;
// Outside any checkout: npx takes a workspace's own package for the one named.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "plexus-check-"));
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The system's processes, by pid. */
function processes() {
  const table = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  const found = new Map();
  for (const line of table.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*\S)\s*$/.exec(line);
    // A zombie has ended: only its parent has not looked yet.
    if (match !== null && !match[4].startsWith("Z")) {
      found.set(Number(match[1]), { pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), started: match[5] });
    }
  }
  return found;
}

/** The process, those it started, and those of its group, each known by its pid and its start. */
function family(/** @type {number} */ pid) {
  const all = processes();
  const members = new Set([pid]);
  for (let grown = true; grown; ) {
    grown = false;
    for (const each of all.values()) {
      if (!members.has(each.pid) && (members.has(each.ppid) || each.pgid === pid)) {
        members.add(each.pid);
        grown = true;
      }
    }
  }
  return [...members].flatMap((member) => (all.has(member) ? [all.get(member)] : []));
}

/** Those that still run, and are not another process that got the pid since. */
function stillRunning(/** @type {Array<{pid: number, started: string}>} */ seen) {
  const all = processes();
  return seen.filter((each) => all.get(each.pid)?.started === each.started);
}

function isAlive(/** @type {number} */ pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killQuietly(/** @type {number} */ pid, /** @type {NodeJS.Signals} */ signal = "SIGKILL") {
  try {
    process.kill(pid, signal);
  } catch {
    // Gone already.
  }
}

/** `plexus mcp`, leading a process group of its own, and a host's calls to it. */
function serve(/** @type {string[]} */ args, /** @type {string | undefined} */ npx, serverCli = cli) {
  const record = path.join(work, `record-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(record, "");
  const kept = Object.entries(process.env).filter(([key]) => !/^(OTEL_|PLEXUS_|npm_|CLAUDE|NODE_OPTIONS)/.test(key));
  const env = {
    ...Object.fromEntries(kept),
    OTEL_SDK_DISABLED: "true",
    PLEXUS_TELEMETRY: "0",
    PLEXUS_CHECK_RECORD: record,
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    npm_config_cache: path.join(home, "npm"),
    npm_config_update_notifier: "false",
    NODE_OPTIONS: `--import=${pathToFileURL(fileURLToPath(new URL("record-server.mjs", import.meta.url)))}`,
  };
  const command =
    npx === undefined
      ? [process.execPath, serverCli]
      : /\.tgz$/.test(npx)
        ? ["npx", "--yes", "--package", path.resolve(npx), "plexus"]
        : ["npx", "--yes", npx];
  const child = spawn(command[0], [...command.slice(1), "mcp", "--home", home, ...args], {
    cwd: work,
    env,
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  /** @type {Map<number, (message: any) => void>} */
  const answers = new Map();
  let buffer = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      answers.get(message.id)?.(message);
    }
  });
  child.stdin.on("error", () => undefined);
  let id = 0;
  /** Calls a tool in a session of its own when one is named. */
  const call = (/** @type {string} */ name, /** @type {object} */ args, /** @type {string | undefined} */ threadId = undefined) =>
    new Promise((resolve, reject) => {
      id += 1;
      answers.set(id, (message) => {
        const text = message.result?.content?.[0]?.text ?? JSON.stringify(message.error);
        if (message.result === undefined || message.result.isError === true) reject(new Error(`${name}: ${text}`));
        else resolve(text);
      });
      const _meta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "plexus-check", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
        ...(threadId === undefined ? {} : { threadId }),
      };
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta } })}\n`);
    });
  const recorded = () => fs.readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return { child, call, recorded, exited };
}

/** The store's directories: one for each image. */
function stored() {
  const store = path.join(home, "profiles", "images");
  return (fs.existsSync(store) ? fs.readdirSync(store) : []).map((entry) => path.join(store, entry));
}

/** Has a server create an image, and answers the one directory that came with it: the check touches no other. */
async function created(/** @type {string} */ image, /** @type {() => Promise<unknown>} */ make) {
  const before = new Set(stored());
  await make();
  const made = stored().filter((directory) => !before.has(directory) && directory.endsWith(`-${image}`));
  if (made.length !== 1) throw new Error(`${made.length} directories came with ${image}, not one.`);
  identities.set(made[0], identityOf(made[0]));
  return made[0];
}

/** What tells each directory created from another made at its path since. */
const identities = new Map();
function identityOf(/** @type {string} */ directory) {
  try {
    const { dev, ino } = fs.statSync(directory);
    return `${dev}:${ino}:${fs.readFileSync(path.join(directory, "plexus", "created.properties"), "utf8")}`;
  } catch {
    return undefined;
  }
}
const stillThere = (/** @type {string} */ directory) => identities.get(directory) !== undefined && identityOf(directory) === identities.get(directory);

/** The VM the start of the image in this directory wrote down, once it did. */
async function vmOf(/** @type {string} */ directory) {
  for (let tries = 0; tries < 1200; tries += 1) {
    try {
      const written = /^pid=(\d+)/m.exec(fs.readFileSync(path.join(directory, "plexus", "endpoint.properties"), "utf8"));
      if (written !== null && isAlive(Number(written[1]))) return Number(written[1]);
    } catch {
      // Not started yet.
    }
    await sleep(50);
  }
  throw new Error(`${path.basename(directory)} did not start.`);
}

/** The VM of an image that is starting, as the system lists it, before it answers. */
async function launchedVm(/** @type {string} */ directory) {
  const imagePath = path.join(directory, `${path.basename(directory)}.image`);
  for (let tries = 0; tries < 6000; tries += 1) {
    const table = execFileSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" });
    const line = table.split("\n").find((each) => each.includes(imagePath));
    if (line !== undefined) return Number(/^\s*(\d+)/.exec(line)?.[1]);
    await sleep(5);
  }
  throw new Error(`${path.basename(directory)} was not launched.`);
}

const create = { ...(options.template === undefined ? {} : { template: options.template }), display: "headless" };

/** The images another server runs beside: their processes and what they hold must stay. */
async function protect() {
  const other = serve(["--scope", scope], undefined, checkoutCli);
  const images = [];
  for (const image of ["kept", "theirs"]) {
    const directory = await created(image, () => other.call("image_create", { ...create, image, disposable: image === "theirs" }));
    const mark = `${image} ${process.pid}`;
    await other.call("evaluate", { image, code: `Smalltalk globals at: #PlexusCheck put: '${mark}'` });
    images.push({ image, directory, mark, vm: family(await vmOf(directory))[0] });
  }
  return {
    other,
    /** What became of them since: nothing, when each runs in the same VM and answers with its mark. */
    harmed: async () => {
      const wrong = [];
      for (const { image, mark, vm } of images) {
        const answer = await other.call("evaluate", { image, code: "Smalltalk globals at: #PlexusCheck" }).catch(String);
        if (stillRunning([vm]).length === 0 || !answer.includes(mark)) wrong.push(image);
      }
      return wrong;
    },
    end: async () => {
      const image = images.filter((each) => stillThere(each.directory)).map((each) => each.image);
      if (image.length > 0) await other.call("image_delete", { image, stop: true });
      other.child.stdin.end();
      await other.exited;
    },
  };
}

/** What must reach the server for a run to have tried its `--close`: how many signals, or the end of its input. */
const awaited = { group: options.replaced ? 0 : 1, eof: 0, term: 1, "eof-term": 1, two: 2, escalate: 2, quit: 2, kill: 0 };

/** Closes the server as `--close` says, and answers when it began, and how long the server then took to end. */
async function close(/** @type {ReturnType<typeof serve>} */ server, /** @type {number} */ pid) {
  const leader = /** @type {number} */ (server.child.pid);
  const at = Date.now();
  // Watched from the start: the gap before a second signal is none of the server's time.
  // Once it ended, its pid may be another process's: nothing more is sent.
  let over = false;
  const ended = (async () => {
    while (isAlive(pid) && Date.now() - at < 60_000) await sleep(2);
    over = true;
    return Date.now() - at;
  })();
  /** The gap from what the server got first, or its end: two of a signal sent together may reach it as one. */
  const gap = async (/** @type {string} */ first) => {
    while (!over && !server.recorded().some((each) => each.what === first)) await sleep(1);
    await sleep(Number(options.gap));
  };
  switch (options.close) {
    case "group":
      server.child.stdin.end();
      process.kill(-leader, "SIGTERM");
      break;
    case "eof":
      server.child.stdin.end();
      break;
    case "term":
      process.kill(pid, "SIGTERM");
      break;
    case "eof-term":
      server.child.stdin.end();
      await gap("EOF");
      if (!over) killQuietly(pid, "SIGTERM");
      break;
    case "two":
    case "escalate":
    case "quit": {
      const first = options.close === "escalate" ? "SIGINT" : "SIGTERM";
      process.kill(pid, first);
      await gap(first);
      if (!over) killQuietly(pid, options.close === "quit" ? "SIGQUIT" : "SIGTERM");
      break;
    }
    case "kill":
      process.kill(-leader, "SIGKILL");
      break;
    default:
      throw new Error(`Unknown --close ${options.close}.`);
  }
  return { at, exitMs: await ended };
}

/** One run, whose server and VMs go with it should it fail. */
async function run(/** @type {number} */ index, /** @type {Awaited<ReturnType<typeof protect>>} */ beside) {
  const server = serve(options.projects ? [] : ["--scope", scope], options.npx);
  /** @type {Array<{pid: number, started: string}>} */
  const owned = [];
  /** @type {string[]} */
  const directories = [];
  try {
    return await closeAndLook(index, beside, server, owned, directories);
  } catch (error) {
    if (server.child.exitCode === null && server.child.signalCode === null) killQuietly(-/** @type {number} */ (server.child.pid));
    for (const each of stillRunning(owned)) killQuietly(each.pid);
    for (const directory of directories.filter(stillThere)) fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

async function closeAndLook(
  /** @type {number} */ index,
  /** @type {Awaited<ReturnType<typeof protect>>} */ beside,
  /** @type {ReturnType<typeof serve>} */ server,
  /** @type {Array<{pid: number, started: string}>} */ owned,
  /** @type {string[]} */ made,
) {
  const images = options.projects ? [`probe${index}a`, `probe${index}b`] : [`probe${index}`];
  for (const [each, image] of images.entries()) {
    const session = options.projects ? `session-${each}` : undefined;
    const project = path.join(work, `project-${each}`);
    fs.mkdirSync(project, { recursive: true });
    const where = options.projects ? { project } : {};
    if (options.image === "starting") {
      made.push(await created(image, () => server.call("image_create", { ...create, ...where, image, disposable: true, start: false }, session)));
      void server.call("image_start", { ...where, image }, session).catch(() => undefined);
      owned.push(...family(await launchedVm(made[each])));
      continue;
    }
    made.push(await created(image, () => server.call("image_create", { ...create, ...where, image, disposable: true }, session)));
    const vm = await vmOf(made[each]);
    if (options.image === "child") {
      // It ignores the request to stop, so only a kill of the group ends it.
      const code = `LibC runCommand: '(trap "" TERM; while :; do sleep 1; done) >/dev/null 2>&1 &'`;
      await server.call("evaluate", { ...where, image, code }, session);
    }
    owned.push(...family(vm));
    if (options.image === "child" && family(vm).length < 2) throw new Error("The VM's child was not seen.");
    if (options.image === "stuck") process.kill(vm, "SIGSTOP");
  }
  const pid = server.recorded().find((each) => each.what === "start")?.pid;
  if (pid === undefined || !isAlive(pid)) throw new Error("The server's pid was not recorded.");

  /** @type {{pid: number, started: string} | undefined} */
  let replacement;
  /** @type {string | undefined} */
  let replacementIdentity;
  if (options.replaced) {
    await beside.other.call("image_stop", { image: images[0] });
    await beside.other.call("image_create", { ...create, image: images[0], disposable: true });
    replacement = family(await vmOf(made[0]))[0];
    replacementIdentity = identityOf(made[0]);
  }

  const { at, exitMs } = await close(server, pid);
  await server.exited;
  // What was killed may take a moment to go.
  for (const until = Date.now() + 1_000; stillRunning(owned).length > 0 && Date.now() < until; ) await sleep(50);

  const left = stillRunning(owned);
  const directories = made.filter(stillThere);
  const replaced = replacement === undefined ? {} : { replacementRuns: stillRunning([replacement]).length === 1 };
  const recorded = server.recorded().filter((each) => each.what !== "start");
  const received = recorded.map((each) => `${each.what}@${each.at - at}`);
  const signals = recorded.filter((each) => each.what.startsWith("SIG")).length;
  const tried = signals >= awaited[/** @type {keyof typeof awaited} */ (options.close)] && (!options.close.startsWith("eof") || recorded.some((each) => each.what === "EOF"));
  const harmed = await beside.harmed();
  const result = {
    run: index, launch: options.npx ?? cli, close: options.close, image: options.image, server: pid, leader: server.child.pid, received, signals, tried, exitMs,
    owned: owned.length, left: left.length, directories: directories.length, harmed, ...replaced,
  };

  for (const each of left) killQuietly(each.pid);
  if (replacementIdentity !== undefined && identityOf(made[0]) === replacementIdentity) await beside.other.call("image_stop", { image: images[0] });
  for (const directory of made.filter(stillThere)) fs.rmSync(directory, { recursive: true, force: true });
  if (stillRunning(owned).length > 0) await sleep(500);
  if (stillRunning(owned).length > 0) throw new Error("A process of the run could not be ended.");
  return result;
}

const beside = await protect();
const results = [];
try {
  for (let index = 1; index <= Number(options.runs); index += 1) {
    const result = await run(index, beside);
    results.push(result);
    if (options.json !== undefined) fs.appendFileSync(options.json, `${JSON.stringify(result)}\n`);
  }
} finally {
  await beside.end();
  fs.rmSync(work, { recursive: true, force: true });
}
const count = (/** @type {(result: any) => boolean} */ test) => results.filter(test).length;
const summary = {
  runs: results.length,
  processesLeft: count((each) => each.left > 0),
  directoriesLeft: count((each) => each.directories > 0),
  othersHarmed: count((each) => each.harmed.length > 0 || each.replacementRuns === false),
  signalsReceived: [...new Set(results.map((each) => each.signals))].sort(),
  // The server had ended before all of the close reached it: the run says nothing of it.
  notTried: count((each) => !each.tried),
  worstExitMs: Math.max(...results.map((each) => each.exitMs)),
};
console.log(JSON.stringify(summary));
if (summary.notTried > 0) {
  console.error(`In ${summary.notTried} of ${summary.runs} runs the server ended before all of --close ${options.close} reached it.${["eof-term", "two", "escalate", "quit"].includes(options.close) ? " Give a shorter --gap." : ""}`);
}
process.exitCode = summary.processesLeft + summary.directoriesLeft + summary.othersHarmed + summary.notTried > 0 ? 1 : 0;
