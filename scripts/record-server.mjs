/**
 * Loaded into the `plexus mcp` that check-mcp-close.mjs starts, by
 * `NODE_OPTIONS=--import`: writes down what reaches that process, each signal
 * and the end of its input, and its exit. The package runner loads it too,
 * and is left as it is: a listener would change what a signal does to it.
 */
import fs from "node:fs";
import path from "node:path";

const file = process.env.PLEXUS_CHECK_RECORD;
const program = path.basename(process.argv[1] ?? "");
if (file !== undefined && process.argv[2] === "mcp" && ["plexus", "start.cjs", "cli.js"].includes(program)) {
  /** @param {string} what */
  const record = (what) =>
    fs.appendFileSync(file, `${JSON.stringify({ at: Date.now(), pid: process.pid, ppid: process.ppid, what })}\n`);
  record("start");
  for (const signal of process.platform === "win32" ? ["SIGTERM", "SIGINT"] : ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"]) {
    process.on(signal, () => record(signal));
  }
  process.stdin.once("end", () => record("EOF"));
  process.once("exit", (code) => record(`exit ${code}`));
}
