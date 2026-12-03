/**
 * An image copied from another rather than made from a template: a Pharo
 * Launcher image, any directory holding one image, or an image of this scope.
 * The image copied is only read: never written, started, stopped or saved.
 */
import fs from "node:fs";
import path from "node:path";
import * as texts from "../answers/texts.js";
import { defaultPharoMcpVersion } from "../config/pharoMcpVersion.js";
import { PlexusError } from "../errors.js";
import { tmpRoot } from "../home.js";
import { readImageRecord } from "../launcher/imageStore.js";
import { imageVmId, slotVersion } from "../launcher/vms.js";
import type { ImageTelemetry } from "../types.js";
import { plexusVersion } from "../version.js";
import { copyTree, moveIntoStore, renameImage } from "./bases.js";
import { claimContent } from "./claims.js";
import type { ImagesContext } from "./context.js";
import { diskName } from "./names.js";
import { prepare } from "./prepare.js";
import {
  exists,
  imageFiles,
  isImage,
  ownedName,
  readProperties,
  removeDirectory,
  writeCreated,
  type ImageFiles,
  type McpSource,
} from "./store.js";

/** The image a copy is made from, and what its files say of where it came from. */
interface Source {
  imagePath: string;
  dir: string;
  /** Its image file's name without `.image`. */
  diskName: string;
  /** The files of the other images its directory holds, left out of the copy. */
  others: string[];
  template?: string;
  category?: string;
}

/** The oldest Pharo whose major version MCP loads on. */
const oldestPharo = 10;

/**
 * Copy the image `from` names into the store as `files`, then prepare it
 * there: its clones made its own, MCP kept or loaded, saved. Whether a VM ran
 * the image copied, whose last save the copy then holds.
 */
export async function createFromImage(
  context: ImagesContext,
  files: ImageFiles,
  from: string,
  options: { script?: string; everyStart: boolean; disposable: boolean },
): Promise<{ sourceRunning: boolean }> {
  const source = sourceOf(context, from);
  checkCopiable(source);
  const sourceRunning = await context.launcher().runsImageFile(source.imagePath);

  // Assembled outside the store and renamed in with its building marker, as a
  // script's build is, so that the store never lists half a copy.
  const assembly = ownedName(path.join(tmpRoot(context.home), `${files.diskName}-`));
  try {
    const before = stamp(source.imagePath);
    copyTree(source.dir, assembly, (name) => name === "plexus" || source.others.includes(name));
    if (stamp(source.imagePath) !== before) {
      throw new PlexusError("create-failed", texts.savedWhileCopied(source.imagePath));
    }
    renameImage(assembly, source.diskName, files.diskName);
    const changes = path.join(assembly, `${files.diskName}.changes`);
    if (!exists(changes)) {
      fs.writeFileSync(changes, "");
    }
    fs.mkdirSync(path.join(assembly, "plexus"), { recursive: true });
    fs.writeFileSync(path.join(assembly, "plexus", "building"), claimContent(context), "utf8");
    moveIntoStore(assembly, files);
  } finally {
    fs.rmSync(assembly, { recursive: true, force: true });
  }

  // The directory is this create's now, as a script's build is once renamed in.
  try {
    const prepared = await prepare(context, files, {
      kind: "copy",
      sources: spellings(source.dir),
      pin: { version: defaultPharoMcpVersion, ...(context.telemetry ? { telemetry: true } : {}) },
      ...(options.script === undefined ? {} : { script: options.script }),
    });
    if (prepared.failure !== undefined) {
      throw new PlexusError("create-failed", `Preparing image ${files.name} failed.\n${prepared.failure}`);
    }
    const loaded = prepared.mcp?.loaded === true;
    const mcp: McpSource =
      options.script !== undefined
        ? { source: "script", script: options.script }
        : loaded
          ? { source: "pin", version: defaultPharoMcpVersion }
          : { source: "image", ...(prepared.mcp?.version === undefined ? {} : { version: prepared.mcp.version }) };
    writeCreated(files, {
      ...(source.template === undefined ? {} : { template: source.template }),
      ...(source.category === undefined ? {} : { category: source.category }),
      from: source.imagePath,
      mcp,
      plexus: plexusVersion,
      at: new Date(),
      ...telemetryOf(prepared.telemetry, loaded && !context.telemetry),
      ...(options.disposable ? { disposable: true } : {}),
    });
    if (options.everyStart && options.script !== undefined) {
      fs.writeFileSync(files.onStart, `${options.script}\n`, "utf8");
    }
    fs.rmSync(files.building, { force: true });
  } catch (error) {
    removeDirectory(context.home, files.dir);
    throw error;
  }
  return { sourceRunning };
}

/**
 * The image `from` names: an image of this scope by its name, else a path,
 * its image file or the directory holding it.
 */
function sourceOf(context: ImagesContext, from: string): Source {
  if (namesAnImage(from)) {
    const files = imageFiles(context, from);
    if (isImage(files)) {
      if (exists(files.building)) {
        throw new PlexusError("building", texts.stillBuilding(files.name));
      }
      const created = readProperties(files.created);
      return {
        imagePath: files.imagePath,
        dir: files.dir,
        diskName: files.diskName,
        others: [],
        ...(created?.template ? { template: created.template } : {}),
        ...(created?.category ? { category: created.category } : {}),
      };
    }
  }
  return sourceAt(context, from);
}

function namesAnImage(from: string): boolean {
  try {
    diskName(from, undefined);
    return true;
  } catch {
    return false;
  }
}

function sourceAt(context: ImagesContext, given: string): Source {
  const resolved = path.resolve(given);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(resolved);
  } catch {
    stat = undefined;
  }
  if (stat === undefined || (!stat.isDirectory() && !(stat.isFile() && resolved.endsWith(".image")))) {
    throw new PlexusError("no-such-image", texts.noImageAt(given));
  }
  const dir = stat.isDirectory() ? resolved : path.dirname(resolved);
  const images = imageFilesIn(dir);
  // The image file given, else the one named after its directory, as Pharo
  // Launcher names it, beside which "Save as" leaves others; else the only one.
  const named = `${path.basename(dir)}.image`;
  const chosen = stat.isFile()
    ? path.basename(resolved)
    : images.includes(named)
      ? named
      : images.length === 1
        ? images[0]
        : undefined;
  if (chosen === undefined) {
    throw images.length === 0
      ? new PlexusError("no-such-image", texts.noImageAt(given))
      : new PlexusError("invalid-arguments", texts.severalImagesIn(dir, images));
  }
  const imagePath = path.join(dir, chosen);
  if (contains(dir, context.home)) {
    throw new PlexusError("invalid-arguments", texts.cannotCopy(imagePath, `its directory holds PLexus's own, ${context.home}`));
  }
  const diskName = chosen.slice(0, -".image".length);
  const others = images
    .filter((image) => image !== chosen)
    .flatMap((image) => [image, `${image.slice(0, -".image".length)}.changes`]);
  const template = readImageRecord({ name: diskName, directory: dir, imagePath }).template?.name;
  return { imagePath, dir, diskName, others, ...(template === undefined ? {} : { template }) };
}

/** What the image's files say keeps it from being copied: 32 bits, no Pharo version, or one MCP does not load on. */
function checkCopiable(source: Source): void {
  const record = readImageRecord({ name: source.diskName, directory: source.dir, imagePath: source.imagePath });
  if (record.architecture === "32") {
    throw new PlexusError("invalid-arguments", texts.cannotCopy(source.imagePath, "it is a 32-bit image, which PLexus does not run"));
  }
  const vm = imageVmId(record);
  if (vm === undefined) {
    throw new PlexusError(
      "invalid-arguments",
      texts.cannotCopy(source.imagePath, "neither its pharo.version, its meta-inf.ston nor its template gives its Pharo version, which picks its VM"),
    );
  }
  const version = slotVersion(vm);
  const major = version === undefined ? undefined : Number(version.slice(0, -1));
  if (major !== undefined && major < oldestPharo) {
    throw new PlexusError(
      "invalid-arguments",
      texts.cannotCopy(source.imagePath, `it is Pharo ${major}.${version!.slice(-1)}, and MCP loads on Pharo ${oldestPharo} and later`),
    );
  }
}

function imageFilesIn(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".image") && !entry.name.startsWith("._"))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** The image file's size and when it was last written: a save changes them. */
function stamp(imagePath: string): string {
  try {
    const stat = fs.statSync(imagePath);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return "gone";
  }
}

/** The directory as given and as its real path, which the image may have recorded either way. */
function spellings(dir: string): string[] {
  let real: string;
  try {
    real = fs.realpathSync.native(dir);
  } catch {
    real = dir;
  }
  return real === dir ? [dir] : [dir, real];
}

function contains(dir: string, inner: string): boolean {
  const relative = path.relative(dir, inner);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Whether a start that enrolls the copy records its calls: yes when its MCP
 * has the OpenTelemetry backend; otherwise not asked, for the pinned MCP
 * loaded without its Telemetry group, or no backend.
 */
function telemetryOf(hasBackend: boolean | undefined, notAsked: boolean): { telemetry?: ImageTelemetry } {
  if (hasBackend === undefined) {
    return {};
  }
  return { telemetry: hasBackend ? { on: true } : { on: false, reason: notAsked ? "not-asked" : "no-backend" } };
}
