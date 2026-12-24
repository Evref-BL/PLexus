#!/usr/bin/env node
// npm puts the `node_modules/.bin` of the folder it is called from in front of
// PATH, so in a project that installs npm's `node` package, `npx` runs PLexus
// on that Node, which may be too old for it. npm names the Node it runs on
// itself in npm_node_execpath: PLexus moves to that one when it is new enough.
//
// This file must load on the old one, whatever its age: it is no ES module,
// names Node's own modules without `node:`, and uses no syntax that is new in
// Node, as the compiler leaves it as it is.
import childProcess = require("child_process");

const manifest = require("../package.json") as { engines: { node: string } };
const oldest = manifest.engines.node.replace(">=", "");

function supported(version: string): boolean {
  const has = version.replace(/^v/, "").split(".").map(Number);
  const needs = oldest.split(".").map(Number);
  return has[0] > needs[0] || (has[0] === needs[0] && has[1] >= needs[1]);
}

/** The Node npm runs on, when PLexus can run on it. */
function nodeOfNpm(): string | undefined {
  const node = process.env.npm_node_execpath;
  if (!node) return undefined;
  const version = childProcess.spawnSync(node, ["-p", "process.version"], { encoding: "utf8", windowsHide: true }).stdout;
  return /^v\d+\.\d+/.test(version || "") && supported(version) ? node : undefined;
}

/** Runs this command on another Node, and ends as it ends. */
function runOn(node: string): void {
  const child = childProcess.spawn(node, [__filename].concat(process.argv.slice(2)), { stdio: "inherit", windowsHide: true });
  const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
  // Windows has no SIGQUIT to listen to.
  if (process.platform !== "win32") signals.push("SIGQUIT");
  signals.forEach((signal) => {
    process.on(signal, () => {
      // Windows gives a console's Ctrl+C to the child too, and `kill` there
      // would end it before it closes.
      if (process.platform !== "win32") child.kill(signal);
    });
  });
  child.on("exit", (code, signal) => {
    if (signal === null) process.exit(code as number);
    signals.forEach((name) => process.removeAllListeners(name));
    process.kill(process.pid, signal);
  });
}

const node = supported(process.version) ? undefined : nodeOfNpm();
if (node) {
  runOn(node);
} else {
  if (!supported(process.version)) {
    process.stderr.write(`PLexus needs Node.js ${oldest} or later, and ${process.execPath} is ${process.version}.\n`);
  }
  require("./load.cjs");
}
