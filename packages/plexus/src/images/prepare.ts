import fs from "node:fs";
import path from "node:path";
import * as texts from "../answers/texts.js";
import { realPath, removeQuietly } from "../launcher/files.js";
import { isAccessViolation } from "../launcher/launchLogs.js";
import { failureMessage, launchOutputExcerpt } from "../launcher/port.js";
import type { ImagesContext } from "./context.js";
import { localLink } from "./localLinks.js";
import { prepareScript, type PrepareSource } from "./scripts.js";
import { newClonesDirectory } from "./shortClones.js";
import { crashStarts } from "./start.js";
import { readProperties, type ImageFiles } from "./store.js";

/**
 * How long a VM may run before it reaches the preparation script: as long as
 * a whole start may take. It needs a few seconds, but the user's preferences
 * run before it and may load code, some of them only once in an image, which
 * is here, and a preparation stopped here is not tried again. One that hangs
 * as it starts never gets there, and may say nothing: an image saved by its
 * MCP server could go on in the process that saved, which took an error of the
 * startup for one of the call's.
 */
const reachScriptMs = 300_000;

/**
 * Make an image from a template of the catalog in the store, under its disk
 * name. What failed, when it did, else which build of the template's archive
 * it holds, when its server said.
 */
export async function createFromTemplate(
  context: ImagesContext,
  files: ImageFiles,
  template: { name: string; category: string },
): Promise<{ failure: string } | { failure?: undefined; build?: string }> {
  const result = await context.launcher().createImage({
    image: files.diskName,
    template: template.name,
    category: template.category,
  });
  if (!result.ok) {
    return { failure: failureMessage(result) };
  }
  return result.data?.build === undefined ? {} : { build: result.data.build };
}

/**
 * Run the preparation in the image, which loads MCP, saves and quits. What
 * failed, when it did: the image's own report first, since it names the
 * Smalltalk error, then the VM's. Why the image refused to be prepared, when
 * it did. Otherwise whether MCP has its OpenTelemetry backend, as the image
 * said, once the clones it forgot are deleted, and for a copy the
 * repositories it kept whose clone is outside it.
 */
export async function prepare(
  context: ImagesContext,
  files: ImageFiles,
  source: PrepareSource,
  platform?: NodeJS.Platform,
): Promise<Prepared> {
  if (source.kind === "script" || (source.kind === "copy" && source.script !== undefined)) {
    const link = localLink(context.home, files.dir, platform);
    return runPreparation(context, files, link === undefined ? source : { ...source, localLink: link });
  }
  const clonesAt = newClonesDirectory(context.home, platform);
  if (clonesAt === undefined) {
    return runPreparation(context, files, source);
  }
  try {
    return await runPreparation(
      context,
      files,
      source.kind === "pin" ? { ...source, clonesAt } : { ...source, pin: { ...source.pin, clonesAt } },
    );
  } finally {
    // What stays is left for the sweep of leftovers.
    await removeQuietly(clonesAt);
  }
}

type Prepared =
  | { failure: string }
  | {
      failure?: undefined;
      refused?: string;
      telemetry?: boolean;
      mcp?: { loaded: boolean; version?: string };
      repositories?: KeptRepositories;
    };

/**
 * Runs the preparation script. A copy of an image saved while it served holds
 * its open sockets, on which Windows may crash the VM as a start's does (see
 * `crashStarts`): the copy is started again when that came before the script.
 */
async function runPreparation(context: ImagesContext, files: ImageFiles, source: PrepareSource): Promise<Prepared> {
  fs.mkdirSync(files.plexusDir, { recursive: true });
  fs.rmSync(files.prepareStatus, { force: true });
  fs.writeFileSync(files.prepareScript, prepareScript(source), "utf8");

  const run = async () => ({
    result: await context.launcher().startImage({
      image: files.diskName,
      script: files.prepareScript,
      detached: false,
      displayMode: "headless",
      reach: { file: files.prepareStatus, withinMs: reachScriptMs },
    }),
    status: readProperties(files.prepareStatus),
  });
  let { result, status } = await run();
  let crashes = 0;
  while (source.kind === "copy" && status === undefined && isAccessViolation(result.launch) && crashes < crashStarts) {
    crashes += 1;
    ({ result, status } = await run());
  }
  if (status?.status === "refused") {
    return { refused: status.message || "the image gave no reason" };
  }
  if (result.ok && status?.status === "ok") {
    deleteForgottenClones(files);
    fs.rmSync(files.prepareScript, { force: true });
    fs.rmSync(files.prepareStatus, { force: true });
    return {
      ...(status.telemetry === "on" || status.telemetry === "off" ? { telemetry: status.telemetry === "on" } : {}),
      ...(status["mcp.loaded"] === undefined
        ? {}
        : {
            mcp: {
              loaded: status["mcp.loaded"] === "true",
              ...(status["mcp.version"] ? { version: status["mcp.version"] } : {}),
            },
          }),
      ...repositoriesOf(status),
    };
  }

  // The image's report names the error. Without one, only what the VM printed
  // says why, and the caller may delete the image with its logs.
  const failure = (
    status?.status === "failed"
      ? [
          `${source.kind === "copy" ? "Preparing the copy" : "Loading MCP"} failed: ${status.message || "the image gave no message"}`,
          ...(result.ok ? [] : [failureMessage(result)]),
        ]
      : [
          result.ok ? "The preparation ended without saying whether MCP loaded." : failureMessage(result),
          ...(result.launch?.neverReached ? [texts.neverReachedScript()] : []),
          ...launchOutputExcerpt(result),
          ...(crashes > 0 ? [texts.vmCrashedAtStart(crashes, "script")] : []),
        ]
  ).join("\n");
  return { failure };
}

/** The repositories a copy kept whose clone is outside it: elsewhere on this machine, or nowhere here. */
export interface KeptRepositories {
  elsewhere: number;
  missing: number;
}

function repositoriesOf(status: Record<string, string>): { repositories?: KeptRepositories } {
  const count = (value: string | undefined) => (value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined);
  const elsewhere = count(status["repositories.elsewhere"]);
  const missing = count(status["repositories.missing"]);
  return elsewhere === undefined || missing === undefined ? {} : { repositories: { elsewhere, missing } };
}

/**
 * Deletes the clones the preparation forgot, which its status names one per
 * `clone=` line: each within the image's directory, and nothing else. A clone
 * that cannot be deleted is left.
 */
function deleteForgottenClones(files: ImageFiles): void {
  let text: string;
  try {
    text = fs.readFileSync(files.prepareStatus, "utf8");
  } catch {
    return;
  }
  const dir = realPath(files.dir);
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (!line.startsWith("clone=")) {
      continue;
    }
    const clone = realPath(line.slice("clone=".length).trim());
    const inside = path.relative(dir, clone);
    if (inside !== "" && !inside.startsWith("..") && !path.isAbsolute(inside)) {
      try {
        fs.rmSync(clone, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // Left: a later load of that project may then need it deleted by hand.
      }
    }
  }
}
