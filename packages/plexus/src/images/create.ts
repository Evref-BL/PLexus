import fs from "node:fs";
import path from "node:path";
import * as texts from "../answers/texts.js";
import { defaultPharoMcpVersion } from "../config/pharoMcpVersion.js";
import { PlexusError } from "../errors.js";
import type { CreateOptions, CreateResult, ImageTelemetry } from "../types.js";
import { plexusVersion } from "../version.js";
import {
  copyBase,
  ensureBase,
  moveIntoStore,
  newBuild,
  renameImage,
} from "./bases.js";
import { claimContent, type ClaimHolder } from "./claims.js";
import type { ImagesContext } from "./context.js";
import { createFromImage } from "./copy.js";
import { removeLeftovers } from "./leftovers.js";
import { describe } from "./list.js";
import { createFromTemplate, prepare } from "./prepare.js";
import { resolveTemplate } from "./templates.js";
import {
  exists,
  imageFiles,
  imageIdentity,
  isFile,
  removeAfterFailure,
  writeCreated,
  type ImageFiles,
  type McpSource,
} from "./store.js";

export type { CreateResult } from "../types.js";

/** A create's result, and whether the image was copied from a base that was already there, which only its span says. */
export type Created = CreateResult & { fromBase: boolean };


/**
 * A new image with MCP in it, saved and not started. Without a script it is a
 * copy of the base for its template; with one, it is built from the template
 * and the script is filed in once. From another image, it is a copy of that
 * image instead, which keeps its MCP or gets the pinned one. Its record says
 * whether a start that enrolls it in OpenTelemetry records its calls, and why
 * not.
 */
export async function create(
  context: ImagesContext,
  name: string,
  options: CreateOptions,
): Promise<Created> {
  const startedAt = context.now();
  const files = imageFiles(context, name);
  if (exists(files.dir)) {
    throw new PlexusError("image-exists", texts.imageExists(name));
  }
  const script = checkedScript(options);
  const from = given(options.from);
  if (from !== undefined) {
    if (given(options.template) !== undefined || given(options.category) !== undefined || options.fresh === true) {
      throw new PlexusError("invalid-arguments", texts.fromTakesNoTemplate());
    }
    await removeLeftovers(context.home);
    const copied = await createFromImage(context, files, from, {
      ...(script === undefined ? {} : { script }),
      everyStart: options.everyStart === true,
      disposable: options.disposable === true,
      ...(given(options.attaches) === undefined ? {} : { attaches: options.attaches! }),
    });
    options.onCreated?.(copied.imageIdentity);
    return {
      ...describe(context, files, []),
      ...(copied.sourceRunning ? { sourceRunning: true as const } : {}),
      ...(copied.repositories === undefined ? {} : { repositories: copied.repositories }),
      fromBase: false,
      seconds: Math.round((context.now() - startedAt) / 100) / 10,
    };
  }
  const template = await resolveTemplate(context, given(options.template), given(options.category));
  await removeLeftovers(context.home);

  const disposable = options.disposable === true;
  let fromBase = false;
  let olderBuild: string | undefined;
  // Read before others may take the image, delete it and make another.
  let identity = "";
  if (script === undefined) {
    const base = await ensureBase(context, template, defaultPharoMcpVersion, { fresh: options.fresh === true });
    fromBase = !base.built;
    olderBuild = base.older;
    await copyBase(context, base.dir, files, (assembled) => {
      recordCreation(assembled, template, { source: "pin", version: defaultPharoMcpVersion }, base.telemetry, disposable);
      identity = imageIdentity(assembled) ?? "";
    });
  } else {
    identity = await buildWithScript(context, files, template, script, options.everyStart === true, disposable);
  }
  options.onCreated?.(identity);

  return {
    ...describe(context, files, []),
    ...(olderBuild === undefined ? {} : { olderBuild }),
    fromBase,
    seconds: Math.round((context.now() - startedAt) / 100) / 10,
  };
}

export function stillBuilding(files: ImageFiles, holder: ClaimHolder | undefined): PlexusError {
  return new PlexusError(
    "building",
    texts.stillBuilding(files.name, holder?.pid),
    holder ? { pid: holder.pid } : undefined,
  );
}

function checkedScript(options: CreateOptions): string | undefined {
  if (options.script === undefined) {
    if (options.everyStart) {
      throw new PlexusError("invalid-arguments", "everyStart needs a script.");
    }
    return undefined;
  }
  const script = path.resolve(options.script);
  if (!isFile(script)) {
    throw new PlexusError("script-not-found", `There is no script at ${script}.`);
  }
  return script;
}

// Made under a build name and renamed in with its building marker before the
// script runs: the image is never in the store unmarked, and a create that
// finds its name taken meanwhile removes its own build and nothing else.
// Answers the image's identity.
// Iceberg repositories the script registers name the directory it stays in.
async function buildWithScript(
  context: ImagesContext,
  files: ImageFiles,
  template: { name: string; category: string },
  script: string,
  everyStart: boolean,
  disposable: boolean,
): Promise<string> {
  const build = newBuild(context, files.name);
  try {
    const created = await createFromTemplate(context, build, template);
    if (created.failure !== undefined) {
      throw new PlexusError("create-failed", `Creating image ${files.name} failed.\n${created.failure}`);
    }
    fs.mkdirSync(build.plexusDir, { recursive: true });
    fs.writeFileSync(build.building, claimContent(context), "utf8");
    renameImage(build.dir, build.diskName, files.diskName);
    await moveIntoStore(build.dir, files);
  } catch (error) {
    await removeAfterFailure(context.home, build);
    throw error;
  }

  // The directory is this create's now: it renamed it in, and a delete
  // refuses it while its marker names this process.
  try {
    const prepared = await prepare(context, files, { kind: "script", script });
    if (prepared.failure !== undefined) {
      throw new PlexusError("create-failed", `Preparing image ${files.name} failed.\n${prepared.failure}`);
    }
    // What the script loaded decides, whether this PLexus enrolls images or not.
    recordCreation(
      files,
      template,
      { source: "script", script },
      prepared.telemetry === undefined ? undefined : prepared.telemetry ? { on: true } : { on: false, reason: "no-backend" },
      disposable,
    );
    if (everyStart) {
      fs.writeFileSync(files.onStart, `${script}\n`, "utf8");
    }
    const identity = imageIdentity(files) ?? "";
    fs.rmSync(files.building, { force: true });
    return identity;
  } catch (error) {
    await removeAfterFailure(context.home, files);
    throw error;
  }
}

function recordCreation(
  files: ImageFiles,
  template: { name: string; category: string },
  mcp: McpSource,
  telemetry: ImageTelemetry | undefined,
  disposable: boolean,
): void {
  writeCreated(files, {
    template: template.name,
    category: template.category,
    mcp,
    plexus: plexusVersion,
    at: new Date(),
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(disposable ? { disposable } : {}),
  });
}

/** A string option that says something, or none. */
function given(option: string | undefined): string | undefined {
  return typeof option === "string" && option.trim() !== "" ? option.trim() : undefined;
}
