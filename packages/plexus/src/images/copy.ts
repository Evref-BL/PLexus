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
import { removeQuietly } from "../launcher/files.js";
import { readImageRecord } from "../launcher/imageStore.js";
import { imageVmId, slotVersion } from "../launcher/vms.js";
import type { ImageTelemetry } from "../types.js";
import { plexusVersion } from "../version.js";
import { moveIntoStore, renameImage } from "./bases.js";
import { claimContent } from "./claims.js";
import type { ImagesContext } from "./context.js";
import { existingLocalLink } from "./localLinks.js";
import { canonicalPath, diskName } from "./names.js";
import { prepare, type KeptRepositories } from "./prepare.js";
import {
  exists,
  imageFiles,
  imageIdentity,
  isFile,
  isImage,
  ownedName,
  readProperties,
  removeAfterFailure,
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
  /** Its directory is named after it, as Pharo Launcher and the store name theirs: the copy takes all of it. */
  whole: boolean;
  template?: string;
  category?: string;
}

/** The oldest Pharo whose major version MCP loads on. */
const oldestPharo = 9;

/**
 * Copy the image `from` names into the store as `files`, then prepare it
 * there: its clones made its own, MCP kept or loaded, saved. Whether a VM ran
 * the image copied, whose last save the copy then holds, and the repositories
 * it kept whose clone is outside the copy, and the copy's identity.
 */
export async function createFromImage(
  context: ImagesContext,
  files: ImageFiles,
  from: string,
  options: { script?: string; everyStart: boolean; disposable: boolean; attaches?: string },
): Promise<{ sourceRunning: boolean; repositories?: KeptRepositories; imageIdentity: string }> {
  const source = sourceOf(context, from);
  checkCopiable(source);
  const sourceRunning = await context.launcher().runsImageFile(source.imagePath);

  const telemetry = context.telemetry && options.script === undefined;
  await copyIntoStore(context, files, source);
  // The directory is this create's now, as a script's build is once renamed in.
  let ours = true;
  try {
    let prepared = await prepareCopy(context, files, source, options, telemetry);
    let telemetryFailed: string | undefined;
    if (prepared.failure !== undefined && telemetry) {
      // Telemetry never fails a create: the copy is made again, from the
      // start since a failed load leaves clones behind, without it.
      telemetryFailed = prepared.failure;
      await removeDirectory(context.home, files.dir);
      // Until the new copy is renamed in, another create may take the name.
      ours = false;
      await copyIntoStore(context, files, source);
      ours = true;
      prepared = await prepareCopy(context, files, source, options, false);
    }
    if (prepared.failure !== undefined) {
      throw new PlexusError("create-failed", `Preparing image ${files.name} failed.\n${prepared.failure}`);
    }
    // A refusal is the image's answer, which a copy without telemetry would give again.
    if (prepared.refused !== undefined) {
      throw new PlexusError("invalid-arguments", texts.cannotCopy(source.shown, prepared.refused));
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
    const identity = imageIdentity(files) ?? "";
    fs.rmSync(files.building, { force: true });
    return { sourceRunning, imageIdentity: identity, ...(prepared.repositories === undefined ? {} : { repositories: prepared.repositories }) };
  } catch (error) {
    if (ours) {
      await removeAfterFailure(context.home, files);
    }
    throw error;
  }
}

/**
 * Copy the image into the store as `files`: assembled outside the store and
 * renamed in with its building marker, as a script's build is, so that the
 * store never lists half a copy. Refused when the image was saved meanwhile.
 */
async function copyIntoStore(context: ImagesContext, files: ImageFiles, source: Source): Promise<void> {
  const assembly = ownedName(path.join(tmpRoot(context.home), `${files.diskName}-`));
  try {
    const before = stamp(source.imagePath);
    await copySource(source, assembly);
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
    await moveIntoStore(assembly, files);
  } finally {
    // What stays is left for the sweep of leftovers: the copy's own error
    // says what went wrong.
    await removeQuietly(assembly);
  }
}

function prepareCopy(
  context: ImagesContext,
  files: ImageFiles,
  source: Source,
  options: { script?: string; attaches?: string },
  telemetry: boolean,
): ReturnType<typeof prepare> {
  const sources = [...new Set([source.givenDir, source.dir])];
  const links = [...new Set(sources.flatMap((dir) => existingLocalLink(dir) ?? []))];
  return prepare(context, files, {
    kind: "copy",
    sources,
    ...(links.length === 0 ? {} : { sourceLinks: links }),
    pin: { version: defaultPharoMcpVersion, ...(telemetry ? { telemetry: true } : {}) },
    ...(options.script === undefined ? {} : { script: options.script }),
    ...(options.attaches === undefined ? {} : { attaches: attachedCheckout(options.attaches) }),
  });
}

/**
 * The checkout a copy attaches once started: the repository name it takes,
 * its directory's as Iceberg names a clone, and the Tonel packages of its
 * source directory, the one its `.project` names, else its root.
 */
function attachedCheckout(checkout: string): { name: string; packages: string[] } {
  const root = path.resolve(checkout);
  let source = "";
  try {
    const project = fs.readFileSync(path.join(root, ".project"), "utf8");
    source = /'srcDirectory'\s*:\s*'((?:[^']|'')*)'/.exec(project)?.[1]?.replaceAll("''", "'") ?? "";
  } catch {
    // No .project: the packages are at the root.
  }
  const directory = path.join(root, source);
  let packages: string[] = [];
  try {
    packages = fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((each) => each.isDirectory() && isFile(path.join(directory, each.name, "package.st")))
      .map((each) => each.name)
      .sort();
  } catch {
    // No source directory: the name alone says which repository it replaces.
  }
  return { name: path.basename(root), packages };
}

/**
 * The image `from` names: an image of this scope by its name, else a path,
 * its image file or the directory holding it.
 */
function sourceOf(context: ImagesContext, from: string): Source {
  if (namesAnImage(from)) {
    const files = imageFiles(context, from);
    if (isImage(files)) {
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

/** A path given as `~` or under `~/` names the user's home directory. */
function expandHome(given: string): string {
  return given === "~" || /^~[\\/]/.test(given) ? path.join(os.homedir(), given.slice(1)) : given;
}

function sourceAt(context: ImagesContext, given: string): Source {
  const givenPath = path.resolve(expandHome(given));
  let real: string;
  let stat: fs.Stats;
  try {
    // A link is followed to the image it leads to; the real path spells each
    // name as the disk does, whatever case or Unicode form it was given in.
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
  // The image file given, else the one named after its directory, as Pharo
  // Launcher names it, beside which "Save as" leaves others; else the only one.
  const named = images.find((image) => image === `${path.basename(dir)}.image`);
  const chosen = stat.isFile() ? path.basename(real) : (named ?? (images.length === 1 ? images[0] : undefined));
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

/**
 * Copy the image's directory into `target`, all of it but PLexus's `plexus`
 * folder and the other images, or only the image's own files when the
 * directory is not named after it. A link is copied as what it leads to, so
 * that the copy writes only its own files; one leading nowhere is left out.
 * Files are cloned where the file system can, a file at a time, so that the
 * server keeps answering other calls meanwhile.
 */
async function copySource(source: Source, target: string): Promise<void> {
  const own = (name: string) =>
    name === `${source.diskName}.image` ||
    name === `${source.diskName}.changes` ||
    /\.sources$|^(pharo\.version|meta-inf\.ston|pharo-local)$/i.test(name);
  await fs.promises.cp(source.dir, target, {
    recursive: true,
    dereference: true,
    mode: fs.constants.COPYFILE_FICLONE,
    filter: (file) => {
      const name = path.basename(file);
      const top = path.dirname(file) === source.dir;
      return (
        file === source.dir ||
        (fs.existsSync(file) && !(top && (name === "plexus" || source.others.includes(name) || (!source.whole && !own(name)))))
      );
    },
  });
}

/**
 * What keeps the image from being copied: PLexus has not finished creating
 * it, it is 32 bits, or it has no Pharo version PLexus reads or one MCP does
 * not load on.
 */
function checkCopiable(source: Source): void {
  if (isFile(path.join(source.dir, "plexus", "building"))) {
    throw new PlexusError("building", texts.cannotCopy(source.shown, "PLexus has not finished creating it"));
  }
  const record = readImageRecord({ name: source.diskName, directory: source.dir, imagePath: source.imagePath });
  if (record.architecture === "32") {
    throw new PlexusError("invalid-arguments", texts.cannotCopy(source.shown, "it is a 32-bit image, which PLexus does not run"));
  }
  const vm = imageVmId(record);
  const version = vm === undefined ? undefined : slotVersion(vm);
  if (version === undefined) {
    throw new PlexusError(
      "invalid-arguments",
      texts.cannotCopy(
        source.shown,
        "neither its pharo.version, its meta-inf.ston, its template nor the name of its sources file gives a Pharo version PLexus reads, which picks its VM. Writing it into a pharo.version file beside it, as 130 for Pharo 13, lets it be copied",
      ),
    );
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
