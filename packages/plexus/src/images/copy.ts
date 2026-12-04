/**
 * An image copied from another rather than made from a template: a Pharo
 * Launcher image, any directory holding one image, or an image of this scope.
 * The image copied is only read: never written, started, stopped or saved.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as texts from "../answers/texts.js";
import { defaultPharoMcpVersion } from "../config/pharoMcpVersion.js";
import { PlexusError } from "../errors.js";
import { tmpRoot } from "../home.js";
import { readImageRecord } from "../launcher/imageStore.js";
import { imageVmId, slotVersion } from "../launcher/vms.js";
import type { ImageTelemetry } from "../types.js";
import { plexusVersion } from "../version.js";
import { moveIntoStore, renameImage } from "./bases.js";
import { buildingState, claimContent } from "./claims.js";
import type { ImagesContext } from "./context.js";
import { canonicalPath, diskName } from "./names.js";
import { prepare } from "./prepare.js";
import {
  exists,
  filesOfDirectory,
  imageFiles,
  isFile,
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
  /** Its image file, by its real path, which the copy reads. */
  imagePath: string;
  /** Its image file as given, which the copy records and its answers say. */
  shown: string;
  /** Its directory, by its real path. */
  dir: string;
  /** Its directory as given, which the image may have recorded rather than the real path. */
  givenDir: string;
  /** Its image file's name without `.image`. */
  diskName: string;
  /** The files of the other images its directory holds, left out of the copy. */
  others: string[];
  /**
   * The directory is the image's own, named after it as Pharo Launcher and
   * the store name theirs: the copy takes all of it. Another, such as a
   * download folder or a checkout, gives only the image's own files.
   */
  whole: boolean;
  template?: string;
  category?: string;
}

/** What a copy writes, decided before anything is: directories, files, links, and what it leaves out. */
interface CopyPlan {
  dirs: string[];
  files: { from: string; to: string }[];
  links: { to: string; target: string }[];
  /** Links leading outside the directory copied, by their path in it: copying them would share their target with it. */
  leftOut: string[];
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
  options: { script?: string; everyStart: boolean; disposable: boolean; attaches?: string },
): Promise<{ sourceRunning: boolean; leftOut: string[]; imageFilesOnly?: string }> {
  const source = sourceOf(context, from);
  checkCopiable(source);
  const plan = planCopy(source);
  const sourceRunning = await context.launcher().runsImageFile(source.imagePath);

  const telemetry = context.telemetry && options.script === undefined;
  await copyIntoStore(context, files, source, plan);
  // The directory is this create's now, as a script's build is once renamed in.
  try {
    let prepared = await prepareCopy(context, files, source, options, telemetry);
    let telemetryFailed: string | undefined;
    if (prepared.failure !== undefined && prepared.phase === "telemetry") {
      // Telemetry never fails a create: the copy is made again without it,
      // since the failed load leaves clones the image saved none of.
      telemetryFailed = prepared.failure;
      removeDirectory(context.home, files.dir);
      await copyIntoStore(context, files, source, plan);
      prepared = await prepareCopy(context, files, source, options, false);
    }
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
      from: source.shown,
      mcp,
      plexus: plexusVersion,
      at: new Date(),
      ...telemetryOf(prepared.telemetry, loaded && !context.telemetry, telemetryFailed),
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
  return { sourceRunning, leftOut: plan.leftOut, ...(source.whole ? {} : { imageFilesOnly: source.givenDir }) };
}

/**
 * Copy the image into the store as `files`: assembled outside the store and
 * renamed in with its building marker, as a script's build is, so that the
 * store never lists half a copy. Refused when the image was saved meanwhile.
 */
async function copyIntoStore(context: ImagesContext, files: ImageFiles, source: Source, plan: CopyPlan): Promise<void> {
  const assembly = ownedName(path.join(tmpRoot(context.home), `${files.diskName}-`));
  try {
    const before = stamp(source.imagePath);
    await copyPlanned(plan, assembly);
    if (stamp(source.imagePath) !== before) {
      throw new PlexusError("create-failed", texts.savedWhileCopied(source.shown));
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
}

function prepareCopy(
  context: ImagesContext,
  files: ImageFiles,
  source: Source,
  options: { script?: string; attaches?: string },
  telemetry: boolean,
): ReturnType<typeof prepare> {
  return prepare(context, files, {
    kind: "copy",
    sources: [...new Set([source.givenDir, ...spellings(source.dir)])],
    pin: { version: defaultPharoMcpVersion, ...(telemetry ? { telemetry: true } : {}) },
    ...(options.script === undefined ? {} : { script: options.script }),
    ...(options.attaches === undefined ? {} : { attaches: options.attaches }),
  });
}

/**
 * The image `from` names: an image of this scope by its name, else a path,
 * its image file or the directory holding it.
 */
function sourceOf(context: ImagesContext, from: string): Source {
  if (namesAnImage(from)) {
    const files = imageFiles(context, from);
    if (isImage(files)) {
      checkFinished(context, files);
      const created = readProperties(files.created);
      return {
        imagePath: files.imagePath,
        shown: files.imagePath,
        dir: files.dir,
        givenDir: files.dir,
        diskName: files.diskName,
        others: [],
        whole: true,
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

/**
 * A refusal for an image PLexus is creating, or whose create ended before it
 * was done: named as this scope names it, or by its path when given one,
 * since it may be another scope's.
 */
function checkFinished(context: ImagesContext, files: ImageFiles, given?: string): void {
  const building = buildingState(context, files);
  if (building.state === "held") {
    throw new PlexusError(
      "building",
      given === undefined ? texts.stillBuilding(files.name, building.holder?.pid) : texts.cannotCopy(given, "PLexus is still creating it"),
    );
  }
  if (building.state === "stale") {
    throw new PlexusError(
      "building",
      given === undefined
        ? texts.neverFinished(files.name)
        : texts.cannotCopy(given, "the PLexus create that made it ended before it was done"),
    );
  }
}

/** A path given as `~` or under `~/` names the user's home directory. */
function expandHome(given: string): string {
  return given === "~" || /^~[\\/]/.test(given) ? path.join(os.homedir(), given.slice(1)) : given;
}

/** Whether two file names are the same file on a disk that ignores case or Unicode normalization. */
function sameName(left: string, right: string): boolean {
  return left.normalize("NFC").toLowerCase() === right.normalize("NFC").toLowerCase();
}

function sourceAt(context: ImagesContext, given: string): Source {
  const givenPath = path.resolve(expandHome(given));
  let real: string;
  let stat: fs.Stats;
  try {
    // A link is followed to the image it leads to, which is the one copied.
    real = fs.realpathSync.native(givenPath);
    stat = fs.statSync(real);
  } catch {
    throw new PlexusError("no-such-image", texts.noImageAt(given));
  }
  if (!stat.isDirectory() && !(stat.isFile() && real.toLowerCase().endsWith(".image"))) {
    throw new PlexusError("no-such-image", texts.noImageAt(given));
  }
  const dir = stat.isDirectory() ? real : path.dirname(real);
  const givenDir = stat.isDirectory() ? givenPath : path.dirname(givenPath);
  const images = imageFilesIn(dir);
  // As the directory spells it, whatever case or normalization it was given in.
  const spelled = (name: string) => images.find((image) => image === name) ?? images.find((image) => sameName(image, name));
  // The image file given, else the one named after its directory, as Pharo
  // Launcher names it, beside which "Save as" leaves others; else the only one.
  const named = spelled(`${path.basename(dir)}.image`);
  const chosen = stat.isFile() ? spelled(path.basename(real)) : (named ?? (images.length === 1 ? images[0] : undefined));
  if (chosen === undefined) {
    throw images.length === 0 || stat.isFile()
      ? new PlexusError("no-such-image", texts.noImageAt(given))
      : new PlexusError("invalid-arguments", texts.severalImagesIn(dir, images));
  }
  const imagePath = path.join(dir, chosen);
  const shown = stat.isFile() ? givenPath : path.join(givenPath, chosen);
  if (contains(dir, canonicalPath(context.home))) {
    throw new PlexusError("invalid-arguments", texts.cannotCopy(shown, `its directory holds PLexus's own, ${context.home}`));
  }
  if (isFile(path.join(dir, "plexus", "building"))) {
    checkFinished(context, filesOfDirectory(dir, path.basename(dir)), shown);
  }
  const diskName = chosen.slice(0, -".image".length);
  const others = images
    .filter((image) => image !== chosen)
    .flatMap((image) => [image, `${image.slice(0, -".image".length)}.changes`]);
  const template = readImageRecord({ name: diskName, directory: dir, imagePath }).template?.name;
  return {
    imagePath,
    shown,
    dir,
    givenDir,
    diskName,
    others,
    whole: chosen === named,
    ...(template === undefined ? {} : { template }),
  };
}

/** Beside an image whose directory is not its own, what of that directory is the image's: Pharo's files and its local directory. */
function imageOwn(name: string, diskName: string): boolean {
  const lower = name.toLowerCase();
  return (
    sameName(name, `${diskName}.image`) ||
    sameName(name, `${diskName}.changes`) ||
    lower.endsWith(".sources") ||
    ["pharo.version", "meta-inf.ston", "pharo-local"].includes(lower)
  );
}

/**
 * What a copy of the image takes, walked before anything is written: its
 * directory but PLexus's `plexus` folder and the other images' files, or only
 * the image's own files when the directory is not its own. A link to a file
 * is copied as that file, so that the copy writes only its own. A link to a
 * directory within the one copied becomes a link to the copy's; one leading
 * outside it, or nowhere, is left out.
 */
function planCopy(source: Source): CopyPlan {
  const plan: CopyPlan = { dirs: [""], files: [], links: [], leftOut: [] };
  const walk = (relative: string, top: boolean) => {
    for (const entry of fs.readdirSync(path.join(source.dir, relative), { withFileTypes: true })) {
      if (top && (entry.name === "plexus" || source.others.includes(entry.name) || (!source.whole && !imageOwn(entry.name, source.diskName)))) {
        continue;
      }
      const inside = path.join(relative, entry.name);
      const from = path.join(source.dir, inside);
      if (entry.isDirectory()) {
        plan.dirs.push(inside);
        walk(inside, false);
      } else if (entry.isFile()) {
        plan.files.push({ from, to: inside });
      } else if (entry.isSymbolicLink()) {
        let target: string;
        let isDirectory: boolean;
        try {
          target = fs.realpathSync.native(from);
          isDirectory = fs.statSync(target).isDirectory();
        } catch {
          plan.leftOut.push(inside);
          continue;
        }
        const within = path.relative(source.dir, target);
        if (!isDirectory) {
          plan.files.push({ from: target, to: inside });
        } else if (within !== "" && !within.startsWith("..") && !path.isAbsolute(within)) {
          plan.links.push({ to: inside, target: within });
        } else {
          plan.leftOut.push(inside);
        }
      }
    }
  };
  walk("", true);
  return plan;
}

/**
 * Write what the plan says under `target`, cloning files where the file
 * system can, a file at a time so that a server serving other calls meanwhile
 * keeps answering them.
 */
async function copyPlanned(plan: CopyPlan, target: string): Promise<void> {
  for (const dir of plan.dirs) {
    await fs.promises.mkdir(path.join(target, dir), { recursive: true });
  }
  for (const file of plan.files) {
    await fs.promises.copyFile(file.from, path.join(target, file.to), fs.constants.COPYFILE_FICLONE);
  }
  for (const link of plan.links) {
    const to = path.join(target, link.to);
    const counterpart = path.join(target, link.target);
    // Windows makes a link to a directory a junction, which needs no privilege and takes an absolute path.
    await (process.platform === "win32"
      ? fs.promises.symlink(counterpart, to, "junction")
      : fs.promises.symlink(path.relative(path.dirname(to), counterpart), to, "dir"));
  }
}

/** What the image's files say keeps it from being copied: 32 bits, no Pharo version, or one MCP does not load on. */
function checkCopiable(source: Source): void {
  const record = readImageRecord({ name: source.diskName, directory: source.dir, imagePath: source.imagePath });
  if (record.architecture === "32") {
    throw new PlexusError("invalid-arguments", texts.cannotCopy(source.shown, "it is a 32-bit image, which PLexus does not run"));
  }
  const vm = imageVmId(record);
  if (vm === undefined) {
    throw new PlexusError(
      "invalid-arguments",
      texts.cannotCopy(
        source.shown,
        `neither its pharo.version, its meta-inf.ston nor its template gives its Pharo version, which picks its VM. ${texts.writePharoVersion()}`,
      ),
    );
  }
  const version = slotVersion(vm);
  if (version === undefined) {
    throw new PlexusError("invalid-arguments", texts.cannotCopy(source.shown, `its Pharo version, ${vm}, is not one PLexus reads. ${texts.writePharoVersion()}`));
  }
  const major = Number(version.slice(0, -1));
  if (major < oldestPharo) {
    throw new PlexusError(
      "invalid-arguments",
      texts.cannotCopy(source.shown, `it is Pharo ${major}.${version.slice(-1)}, and MCP loads on Pharo ${oldestPharo} and later`),
    );
  }
}

function imageFilesIn(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".image") && !entry.name.startsWith("._"))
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
  const relative = path.relative(canonicalPath(dir), inner);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Whether a start that enrolls the copy records its calls: yes when its MCP
 * has the OpenTelemetry backend; otherwise not asked, for the pinned MCP
 * loaded without its Telemetry group, or no backend.
 */
function telemetryOf(hasBackend: boolean | undefined, notAsked: boolean, loadFailed?: string): { telemetry?: ImageTelemetry } {
  if (loadFailed !== undefined) {
    return { telemetry: { on: false, reason: "load-failed", detail: loadFailed.slice(0, 300) } };
  }
  if (hasBackend === undefined) {
    return {};
  }
  return { telemetry: hasBackend ? { on: true } : { on: false, reason: notAsked ? "not-asked" : "no-backend" } };
}
