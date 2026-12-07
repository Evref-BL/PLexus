import fs from "node:fs";
import path from "node:path";
import { realPath } from "../launcher/files.js";
import { failureMessage, launchOutputTail } from "../launcher/port.js";
import type { ImagesContext } from "./context.js";
import { prepareScript, type PrepareSource } from "./scripts.js";
import { readProperties, type ImageFiles } from "./store.js";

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
): Promise<
  | { failure: string }
  | {
      failure?: undefined;
      refused?: string;
      telemetry?: boolean;
      mcp?: { loaded: boolean; version?: string };
      repositories?: KeptRepositories;
    }
> {
  fs.mkdirSync(files.plexusDir, { recursive: true });
  fs.rmSync(files.prepareStatus, { force: true });
  fs.writeFileSync(files.prepareScript, prepareScript(source), "utf8");

  const result = await context.launcher().startImage({
    image: files.diskName,
    script: files.prepareScript,
    detached: false,
    displayMode: "headless",
  });
  const status = readProperties(files.prepareStatus);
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

  const reasons = [
    status?.status === "failed"
      ? `${source.kind === "copy" ? "Preparing the copy" : "Loading MCP"} failed: ${status.message || "the image gave no message"}`
      : undefined,
    result.ok ? undefined : failureMessage(result),
  ].filter((reason): reason is string => reason !== undefined);
  const failure = [
    // A launch that failed says how in its own message. One that ended well
    // without a status leaves only what the VM printed to say why.
    ...(reasons.length > 0
      ? reasons
      : ["The preparation ended without saying whether MCP loaded.", ...launchOutputTail(result)]),
  ].join("\n");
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
