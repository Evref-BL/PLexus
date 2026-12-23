#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

// npm puts the `node_modules/.bin` of the folder it is called from in front of
// PATH, so in a project that installs npm's `node` package, `npx` runs PLexus
// on that Node, which may be too old for it. npm names the Node it runs on
// itself in npm_node_execpath: PLexus moves to that one when it is new enough.
//
// This file loads on a Node that `main.js` does not: it imports nothing of
// PLexus, and uses nothing that is new in Node, syntax included.

const { engines } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  engines: { node: string };
};
const oldest = engines.node.replace(">=", "");

function supported(version: string): boolean {
  const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
  const [oldestMajor, oldestMinor] = oldest.split(".").map(Number);
  return major > oldestMajor || (major === oldestMajor && minor >= oldestMinor);
}

/** The Node npm runs on, when PLexus can run on it. */
function nodeOfNpm(): string | undefined {
  const node = process.env.npm_node_execpath;
  if (!node) return undefined;
  const { stdout } = spawnSync(node, ["-p", "process.version"], { encoding: "utf8", windowsHide: true });
  return /^v\d+\.\d+/.test(stdout || "") && supported(stdout) ? node : undefined;
}

/** Runs this command on another Node, and ends as it ends. */
function runOn(node: string): void {
  const child = spawn(node, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit", windowsHide: true });
  const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
  // Windows has no SIGQUIT to listen to.
  if (process.platform !== "win32") signals.push("SIGQUIT");
  for (const signal of signals) {
    process.on(signal, () => {
      // Windows gives a console's Ctrl+C to the child too, and `kill` there
      // would end it before it closes.
      if (process.platform !== "win32") child.kill(signal);
    });
  }
  child.on("error", (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(signal ? 128 + constants.signals[signal] : (code as number)));
}

const node = supported(process.version) ? undefined : nodeOfNpm();
if (node) {
  runOn(node);
} else {
  if (!supported(process.version)) {
    process.stderr.write(`PLexus needs Node.js ${oldest} or later, and ${process.execPath} is ${process.version}.\n`);
  }
  import("./main.js").catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
