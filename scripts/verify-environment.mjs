#!/usr/bin/env node
/**
 * What this machine can run PLexus with: the commands, and the template
 * catalog, which a create reads first.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function report(name, ok, detail = "") {
  const status = ok ? "OK" : "MISSING";
  console.log(`${name.padEnd(34)} ${status}${detail ? `  ${detail}` : ""}`);
  return ok;
}

function commandVersion(command) {
  const result = spawnSync(command, ["--version"], {
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  return result.status === 0 ? result.stdout.trim().split("\n")[0] : undefined;
}

async function catalogReachable(url) {
  try {
    const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(30_000) });
    return { ok: response.ok, detail: `${response.status} ${response.statusText}`.trim() };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function main() {
  let ok = true;

  for (const command of ["node", "npm", "git"]) {
    const version = commandVersion(command);
    ok = report(command, Boolean(version), version ?? "") && ok;
  }

  const distEntry = path.join(repoRoot, "packages", "plexus", "dist", "index.js");
  if (!fs.existsSync(distEntry)) {
    console.log("");
    console.log("Run npm run build first: this reads the built package.");
    return 1;
  }
  const { plexusHome } = await import(distEntry);
  console.log("");
  console.log(`PLexus home: ${plexusHome()}`);

  const catalog = await catalogReachable("https://files.pharo.org/pharo-launcher/sources.list");
  ok = report("template catalog (files.pharo.org)", catalog.ok, catalog.ok ? "" : catalog.detail) && ok;

  console.log("");
  console.log(ok ? "Environment looks usable." : "Something above is missing.");
  return ok ? 0 : 1;
}

main()
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
