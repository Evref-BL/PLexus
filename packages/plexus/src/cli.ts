#!/usr/bin/env node
import { text as readAll } from "node:stream/consumers";
import { runCli } from "./commandLine.js";
import { leaveOutNpxOptions } from "./npxOptions.js";
import { startTelemetry } from "./telemetry/sdk.js";
import { applySettingsFile, quietImageDiagnostics } from "./telemetry/settings.js";

const argv = process.argv.slice(2);
// Joining the tools' telemetry writes the settings file; it enrolls the
// images this command handles too, unless PLEXUS_TELEMETRY says otherwise.
if (Object.keys(applySettingsFile(process.env)).length > 0 && process.env.PLEXUS_TELEMETRY === undefined) {
  process.env.PLEXUS_TELEMETRY = "1";
}
quietImageDiagnostics(process.env);
leaveOutNpxOptions(process.env);
const telemetry = await startTelemetry(process.env, { longLived: argv[0] === "mcp" });

/**
 * Ends the process once a command is done, `plexus mcp`'s host has closed its
 * input, or a signal came: what is left of its spans goes within the bound
 * shutdown keeps, and it exits once stdout has taken what was written. It
 * does not wait for the event loop to empty, which an export still connecting
 * to a collector that does not answer would keep from happening for minutes.
 */
let ending = false;
function end(code: number): void {
  if (ending) return;
  ending = true;
  process.exitCode = code;
  void telemetry.shutdown().finally(() => process.stdout.write("", () => process.exit(code)));
}

// A signal ends a command at once, through `end`, so that the VM a start
// waits for, which leads a process group of its own and so gets no signal
// the terminal sends, is killed as the process exits: a hangup too. `plexus
// mcp` closes first, and stops the disposable images it launched within the
// bound its close keeps; a second signal ends it at once.
const closing = new AbortController();
let signalled: number | undefined;
// Windows has no SIGQUIT to listen to.
const signals = [["SIGTERM", 143], ["SIGINT", 130], ["SIGHUP", 129], ...(process.platform === "win32" ? [] : [["SIGQUIT", 131]] as const)] as const;
for (const [signal, code] of signals) {
  process.on(signal, () => {
    if (argv[0] !== "mcp" || signalled !== undefined) {
      end(signalled ?? code);
      return;
    }
    signalled = code;
    closing.abort();
  });
}

telemetry
  .within(() =>
    runCli(argv, {
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
      stdin: () => readAll(process.stdin),
      env: process.env,
      closing: closing.signal,
    }),
  )
  .then(
    (code) => end(signalled ?? code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      end(1);
    },
  );
