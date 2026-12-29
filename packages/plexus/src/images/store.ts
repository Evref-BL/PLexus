/**
 * An image is a directory of the store holding `<dir>/<dir>.image`. What
 * PLexus keeps about it is in `<dir>/plexus/` and goes with it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as texts from "../answers/texts.js";
import { PlexusError } from "../errors.js";
import { parseProperties } from "../properties.js";
import { storeRoot, tmpRoot } from "../home.js";
import { removeQuietly, renameRetrying } from "../launcher/files.js";
import type { ImageInfo, ImageTelemetry, TelemetryOffReason } from "../types.js";
import type { ImagesContext } from "./context.js";
import { buildPrefix, diskName, nameOfDisk } from "./names.js";

export interface ImageFiles {
  name: string;
  diskName: string;
  dir: string;
  imagePath: string;
  plexusDir: string;
  created: string;
  onStart: string;
  endpoint: string;
  startScript: string;
  startStatus: string;
  commits: string;
  processFailures: string;
  processFailuresTold: string;
  launchLock: string;
  building: string;
  prepareScript: string;
  prepareStatus: string;
}

/**
 * The files of the image a caller names: of the directory whose name differs
 * from its disk name only in case when the store holds no exact one, as
 * macOS and Windows find it, so every system finds the same image. Named as
 * the store spells it. An image of the earlier scope is found when this
 * scope has none of that name.
 */
export function imageFiles(context: ImagesContext, name: string): ImageFiles {
  const files = filesInScope(context, name, context.scope);
  if (context.earlierScope === undefined || exists(files.dir)) {
    return files;
  }
  const earlier = filesInScope(context, name, context.earlierScope);
  return exists(earlier.dir) ? earlier : files;
}

function filesInScope(context: ImagesContext, name: string, scope: string | undefined): ImageFiles {
  const store = storeRoot(context.home);
  const disk = storedSpelling(store, diskName(name, scope));
  return filesOfDirectory(path.join(store, disk), nameOfDisk(disk, scope) ?? name);
}

function storedSpelling(store: string, disk: string): string {
  let entries: string[];
  try {
    entries = fs.readdirSync(store);
  } catch {
    return disk;
  }
  if (entries.includes(disk)) {
    return disk;
  }
  const lower = disk.toLowerCase();
  return entries.find((entry) => entry.toLowerCase() === lower) ?? disk;
}

export function filesOfDirectory(
  dir: string,
  name: string,
  disk = path.basename(dir),
): ImageFiles {
  const plexusDir = path.join(dir, "plexus");
  return {
    name,
    diskName: disk,
    dir,
    imagePath: path.join(dir, `${disk}.image`),
    plexusDir,
    created: path.join(plexusDir, "created.properties"),
    onStart: path.join(plexusDir, "on-start"),
    endpoint: path.join(plexusDir, "endpoint.properties"),
    startScript: path.join(plexusDir, "start.st"),
    startStatus: path.join(plexusDir, "start-status.properties"),
    commits: path.join(plexusDir, "commits"),
    processFailures: path.join(plexusDir, "process-failures.json"),
    processFailuresTold: path.join(plexusDir, "process-failures-told.json"),
    launchLock: path.join(plexusDir, "launch.lock"),
    building: path.join(plexusDir, "building"),
    prepareScript: path.join(plexusDir, "prepare.st"),
    prepareStatus: path.join(plexusDir, "prepare-status.properties"),
  };
}

/** The image's directory holds its image file. */
export function isImage(files: ImageFiles): boolean {
  return isFile(files.imagePath);
}

/** The image a caller names, refused when the store has no such image. */
export function existingImage(context: ImagesContext, name: string): ImageFiles {
  const files = imageFiles(context, name);
  if (!isImage(files)) {
    throw noSuchImage(files);
  }
  return files;
}

export function noSuchImage(files: ImageFiles): PlexusError {
  return new PlexusError("no-such-image", texts.noSuchImage(files.name));
}

export function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function exists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * `key=value` lines, as Pharo writes them with a bare cr and Node with lf.
 * Nothing when the file is absent.
 */
export function readProperties(file: string): Record<string, string> | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  return parseProperties(text);
}

/** The commit ids the start script wrote, one a line; none when it wrote no file. */
export function commitsOf(files: ImageFiles): string[] {
  try {
    return fs.readFileSync(files.commits, "utf8").split(/\r\n|\n|\r/).filter((line) => /^[0-9a-f]{40,64}$/.test(line));
  } catch {
    return [];
  }
}

function writeProperties(file: string, properties: Record<string, string>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, propertiesText(properties), "utf8");
}

export function propertiesText(properties: Record<string, string>): string {
  return Object.entries(properties)
    .map(([key, value]) => `${key}=${value.replace(/[\r\n]+/g, " ")}\n`)
    .join("");
}

export function readFirstLine(file: string): string | undefined {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split(/\r\n|\n|\r/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
  } catch {
    return undefined;
  }
}

/**
 * What tells the image from another made under its name once it was deleted:
 * its directory's inode, which the system may give again, and what its create
 * recorded, the time among it. Undefined for an image that is not there.
 */
export function imageIdentity(files: ImageFiles): string | undefined {
  try {
    const { dev, ino } = fs.statSync(files.dir, { bigint: true });
    return `${dev}:${ino}:${exists(files.created) ? fs.readFileSync(files.created, "utf8") : ""}`;
  } catch {
    return undefined;
  }
}

export type McpSource = NonNullable<ImageInfo["mcp"]>;

export function writeCreated(
  files: ImageFiles,
  created: {
    template?: string;
    category?: string;
    mcp: McpSource;
    plexus: string;
    at: Date;
    telemetry?: ImageTelemetry;
    disposable?: boolean;
    from?: string;
  },
): void {
  writeProperties(files.created, {
    ...(created.template === undefined ? {} : { template: created.template }),
    ...(created.category === undefined ? {} : { category: created.category }),
    ...(created.from === undefined ? {} : { from: created.from }),
    mcp:
      created.mcp.source === "pin"
        ? `pin:${created.mcp.version}`
        : created.mcp.source === "script"
          ? `script:${created.mcp.script}`
          : `image:${created.mcp.version ?? ""}`,
    plexus: created.plexus,
    created: created.at.toISOString(),
    ...(created.telemetry === undefined ? {} : telemetryProperties(created.telemetry)),
    ...(created.disposable === true ? { disposable: "true" } : {}),
  });
}

/** `telemetry=on`, or `telemetry=off` with `telemetry.reason` and `telemetry.detail` when known, as the start script writes them too. */
function telemetryProperties(telemetry: ImageTelemetry): Record<string, string> {
  if (telemetry.on) {
    return { telemetry: "on" };
  }
  return {
    telemetry: "off",
    ...(telemetry.reason === undefined ? {} : { "telemetry.reason": telemetry.reason }),
    ...(telemetry.detail === undefined ? {} : { "telemetry.detail": telemetry.detail }),
  };
}

const offReasons: readonly TelemetryOffReason[] = ["not-asked", "base-failed", "load-failed", "no-backend", "switch-failed"];

/** What `telemetryProperties` wrote, or nothing when the properties say neither on nor off. */
export function telemetryOf(properties: Record<string, string> | undefined): ImageTelemetry | undefined {
  switch (properties?.telemetry) {
    case "on":
      return { on: true };
    case "off": {
      const reason = offReasons.find((each) => each === properties["telemetry.reason"]);
      const detail = properties["telemetry.detail"];
      return {
        on: false,
        ...(reason === undefined ? {} : { reason }),
        ...(detail ? { detail } : {}),
      };
    }
    default:
      return undefined;
  }
}

export function mcpSourceOf(value: string | undefined): McpSource | undefined {
  if (value?.startsWith("pin:")) {
    return { source: "pin", version: value.slice("pin:".length) };
  }
  if (value?.startsWith("script:")) {
    return { source: "script", script: value.slice("script:".length) };
  }
  if (value?.startsWith("image:")) {
    const version = value.slice("image:".length);
    return version === "" ? { source: "image" } : { source: "image", version };
  }
  return undefined;
}

function randomSuffix(): string {
  return crypto.randomBytes(4).toString("hex");
}

/**
 * A path only this process uses while it works on it: `prefix`, then its pid
 * and a random part. The pid says whose it is, so that what a process left
 * when it was killed can be told from what a running one is working on.
 */
export function ownedName(prefix: string): string {
  return `${prefix}${process.pid}-${randomSuffix()}`;
}

/** The process an owned name belongs to, or nothing for a name that is not one. */
export function ownerOf(name: string): number | undefined {
  const pid = /-(\d+)-[0-9a-f]{8}$/.exec(name)?.[1];
  return pid === undefined ? undefined : Number(pid);
}

/**
 * Remove a directory: rename it out of the store first, so that nothing
 * lists or launches a half-removed image while the files go. Once the
 * directory is out of the store, what cannot be removed is left for the sweep
 * of leftovers.
 */
export async function removeDirectory(
  home: string,
  dir: string,
  options: { wait?: boolean; platform?: NodeJS.Platform } = {},
): Promise<void> {
  const out = await moveOut(home, dir, options);
  if (out !== undefined) {
    await removeQuietly(out);
  }
}

/**
 * Renames a directory to where it is removed, under a name that no list shows
 * and that the sweep of leftovers finds: into tmp, or beside itself when it is
 * on another volume than tmp. Answers where it went, or nothing when there was
 * no directory. Windows holds a directory for a moment after a VM that ran in
 * it ends, so the rename tries again for a while, unless told not to wait.
 */
export async function moveOut(
  home: string,
  dir: string,
  options: { wait?: boolean; platform?: NodeJS.Platform } = {},
): Promise<string | undefined> {
  const rename = async (to: string): Promise<void> => {
    if (options.wait === false) {
      fs.renameSync(dir, to);
    } else {
      await renameRetrying(dir, to, options.platform);
    }
  };
  fs.mkdirSync(tmpRoot(home), { recursive: true });
  let out = ownedName(path.join(tmpRoot(home), `${path.basename(dir)}-`));
  try {
    try {
      await rename(out);
    } catch (error) {
      if (errorCode(error) !== "EXDEV") {
        throw error;
      }
      out = ownedName(path.join(path.dirname(dir), buildPrefix));
      await rename(out);
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  return out;
}

/**
 * Removes what a failed create made, and never fails itself: the create's own
 * error says what went wrong. A build that stays is left for the sweep of
 * leftovers. An image that stays gets an empty building marker, which names
 * no process, so it soon lists as unfinished and a delete can remove it.
 */
export async function removeAfterFailure(home: string, files: ImageFiles): Promise<void> {
  try {
    await removeDirectory(home, files.dir);
  } catch {
    try {
      if (fs.existsSync(files.building)) {
        fs.writeFileSync(files.building, "", "utf8");
      }
    } catch {
      // It goes stale when the process that made it ends.
    }
  }
}

export function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/**
 * Whether a process runs with this pid. One of 0 or less names a group, and
 * one no process can have is refused: neither is a process that runs.
 */
export function isPidAlive(pid: number): boolean {
  if (!(pid > 0)) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A process this one may not signal still runs.
    return errorCode(error) === "EPERM";
  }
}
