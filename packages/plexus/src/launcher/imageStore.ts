/**
 * The images of the store, read by Pharo Launcher's rule, which the images it
 * made before PLexus made its own follow.
 *
 * The Launcher never writes an image's file into its STON
 * (`PhLImage class>>stonAllInstVarNames` rejects `#file`), and its text table
 * pads and shortens cells, so neither names an image reliably. Its own rule is
 * `PhLDirectoryBasedImageRepository>>withImagesFilesCollect:`: an image is a
 * directory `D` of the images directory holding `D.image` and `D.changes`,
 * named `D`. The same in 3.0, 3.4.5 and 4.0-alpha-2.
 */
import fs from "node:fs";
import path from "node:path";
import type { LauncherImage, LauncherProcess, NotAnImage } from "./models.js";
import type { NativeProcess } from "./processTools.js";
import {
  firstObjectOpen,
  objectFields,
  stonFields,
  stringValue,
  urlValue,
} from "./ston.js";

/** An image, as the cheap pass reads it: its name and its files. */
export interface ImageEntry {
  name: string;
  directory: string;
  imagePath: string;
  /** When `D.image` was last written: ISO 8601, UTC, whole seconds. */
  modified: string;
}

export interface ImageScan {
  imagesDir: string;
  exists: boolean;
  /** In name order, by code point. */
  images: ImageEntry[];
  /** In name order, by code point. */
  notImages: NotAnImage[];
}

function fileStat(filePath: string): fs.Stats | undefined {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat : undefined;
  } catch {
    return undefined;
  }
}

function isDirectory(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function readTextFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function isoSeconds(date: Date): string {
  return new Date(Math.floor(date.getTime() / 1000) * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
}

/** What the directory `name` of the images directory is. */
export type ImageDirectory =
  | { kind: "image"; image: ImageEntry }
  | { kind: "not-an-image"; notAnImage: NotAnImage }
  | { kind: "missing"; directory: string };

/** Reads one directory of the images directory, under exactly this name. */
export function readImageDirectory(
  imagesDir: string,
  name: string,
): ImageDirectory {
  const directory = path.join(imagesDir, name);
  if (!isDirectory(directory)) {
    return { kind: "missing", directory };
  }

  const imagePath = path.join(directory, `${name}.image`);
  const image = fileStat(imagePath);
  const hasChanges = fileStat(path.join(directory, `${name}.changes`)) !== undefined;
  if (image && hasChanges) {
    return {
      kind: "image",
      image: { name, directory, imagePath, modified: isoSeconds(image.mtime) },
    };
  }

  return {
    kind: "not-an-image",
    notAnImage: { name, directory, hasImage: image !== undefined, hasChanges },
  };
}

/** Compares names by code point, which `<` on strings does not for every one. */
export function compareCodePoints(left: string, right: string): number {
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const a = left.codePointAt(i)!;
    const b = right.codePointAt(j)!;
    if (a !== b) {
      return a - b;
    }
    i += a > 0xffff ? 2 : 1;
    j += b > 0xffff ? 2 : 1;
  }

  return left.length - i - (right.length - j);
}

function byName(left: { name: string }, right: { name: string }): number {
  return compareCodePoints(left.name, right.name);
}

/**
 * The cheap pass: every directory of the images directory, as an image or not,
 * with no metadata. A hidden directory is skipped, which the Launcher does
 * not do: those are this server's temporary copies (`.<name>.copy-….tmp`).
 */
export function scanImages(imagesDir: string): ImageScan {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(imagesDir, { withFileTypes: true });
  } catch {
    return {
      imagesDir,
      exists: fs.existsSync(imagesDir),
      images: [],
      notImages: [],
    };
  }

  const images: ImageEntry[] = [];
  const notImages: NotAnImage[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    if (
      !entry.isDirectory() &&
      !(entry.isSymbolicLink() && isDirectory(path.join(imagesDir, entry.name)))
    ) {
      continue;
    }

    const read = readImageDirectory(imagesDir, entry.name);
    if (read.kind === "image") {
      images.push(read.image);
    } else if (read.kind === "not-an-image") {
      notImages.push(read.notAnImage);
    }
  }

  return {
    imagesDir,
    exists: true,
    images: images.sort(byName),
    notImages: notImages.sort(byName),
  };
}

/**
 * The one named exactly so, else the one whose name differs from it only in
 * case: the Launcher's `imageNamed:` and `hasImageNamed:` compare names
 * ignoring case.
 */
export function findByName<T extends { name: string }>(
  items: readonly T[],
  name: string,
): T | undefined {
  const lower = name.toLowerCase();
  return (
    items.find((item) => item.name === name) ??
    items.find((item) => item.name.toLowerCase() === lower)
  );
}

/**
 * Those whose name contains the filter, case-sensitive, as the Launcher's
 * `includesSubstring:`.
 */
export function filterByName<T extends { name: string }>(
  items: readonly T[],
  nameFilter: string | undefined,
): T[] {
  return nameFilter === undefined
    ? [...items]
    : items.filter((item) => item.name.includes(nameFilter));
}

/** What a directory lacks to be the image it is named after. */
export function whatItLacks(
  notAnImage: Pick<NotAnImage, "name" | "hasImage" | "hasChanges">,
): string {
  const { name, hasImage, hasChanges } = notAnImage;
  if (!hasImage && !hasChanges) {
    return `holds neither ${name}.image nor ${name}.changes`;
  }

  return hasImage ? `holds no ${name}.changes` : `holds no ${name}.image`;
}

// meta-inf.ston is read as the Launcher writes it, pretty-printed: `#key :
// value`, any spacing, `''` for one quote.

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.length === 0 ? undefined : value;
}

interface MetaInf {
  pharoVersion?: string;
  architecture?: string;
  template?: { name: string; url?: string };
  vmId?: string;
}

/** What the Launcher records about an image, read from its meta-inf.ston. */
export function readMetaInf(source: string): MetaInf {
  const open = firstObjectOpen(source);
  if (open < 0) {
    return {};
  }

  const fields = stonFields(source, open);
  const template = objectFields(fields.get("originTemplate"));
  const templateName = nonEmpty(stringValue(template?.get("name")));
  const templateUrl = nonEmpty(urlValue(template?.get("url")));
  const configurations = fields.get("launchConfigurations");
  const firstConfigurationOpen =
    configurations === undefined ? -1 : firstObjectOpen(configurations);
  const vm =
    firstConfigurationOpen < 0
      ? undefined
      : objectFields(
          stonFields(configurations!, firstConfigurationOpen).get("vm"),
        );
  const pharoVersion = nonEmpty(stringValue(fields.get("pharoVersion")));
  const architecture = nonEmpty(stringValue(fields.get("architecture")));
  const vmId = nonEmpty(stringValue(vm?.get("id")));

  return {
    ...(pharoVersion ? { pharoVersion } : {}),
    ...(architecture ? { architecture } : {}),
    ...(templateName
      ? { template: { name: templateName, ...(templateUrl ? { url: templateUrl } : {}) } }
      : {}),
    ...(vmId ? { vmId } : {}),
  };
}

/**
 * The architecture an image's header says: its first four bytes, read
 * little-endian, are its format (`PhLVirtualMachineManager class>>imageFormat64bits`,
 * `imageFormat32bits`, `imageFormatPreSpur`).
 */
export function headerArchitecture(imagePath: string): "64" | "32" | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(imagePath, "r");
    const header = Buffer.alloc(4);
    if (fs.readSync(descriptor, header, 0, 4, 0) < 4) {
      return undefined;
    }

    const format = header.readUInt32LE(0);
    if (format === 68021) {
      return "64";
    }
    return format === 6521 || format === 6505 ? "32" : undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) {
      fs.closeSync(descriptor);
    }
  }
}

function asArchitecture(value: string | undefined): "64" | "32" | undefined {
  return value === "64" || value === "32" ? value : undefined;
}

/** The Pharo version as Pharo says it: "140" is 14.0 and "61" is 6.1; anything else as it is. */
export function pharoVersionText(raw: string | undefined): string | undefined {
  return raw !== undefined && /^\d{2,3}$/.test(raw) ? `${raw.slice(0, -1)}.${raw.slice(-1)}` : raw;
}

/**
 * The full pass, for one image: what its meta-inf.ston, its pharo.version and
 * its header say. A missing or unreadable file leaves its fields out, and
 * `pids` is left out: no process is listed.
 */
export function readLauncherImage(entry: ImageEntry): LauncherImage {
  const metaInfSource = readTextFile(path.join(entry.directory, "meta-inf.ston"));
  const metaInf = metaInfSource === undefined ? {} : readMetaInf(metaInfSource);
  const pharoVersion = pharoVersionText(
    metaInf.pharoVersion ??
      nonEmpty(readTextFile(path.join(entry.directory, "pharo.version"))?.trim()),
  );
  const architecture =
    asArchitecture(metaInf.architecture) ?? headerArchitecture(entry.imagePath);

  return {
    name: entry.name,
    imagePath: entry.imagePath,
    ...(pharoVersion ? { pharoVersion } : {}),
    ...(architecture ? { architecture } : {}),
    ...(metaInf.template ? { template: metaInf.template } : {}),
    ...(metaInf.vmId ? { vmId: metaInf.vmId } : {}),
    modified: entry.modified,
  };
}

function isBound(char: string | undefined): boolean {
  return char === undefined || /\s/.test(char) || char === '"' || char === "'";
}

/**
 * Where a command line first names this file, or -1: where it holds the path,
 * starting at the start of the line or after whitespace or a quote, and ending
 * at its end or before whitespace or a quote. On Windows case does not count,
 * and `/` and `\` are alike.
 *
 * Matched from the image's side because `ps` prints no quotes: for
 * `…/images/MCP debug/MCP debug.image` a token read off the line is
 * `debug.image`, which resolves nowhere. The bounds keep a longer path that
 * ends with this one (`/y/x/images/D/D.image` for `/x/images/D/D.image`), or
 * a file whose name starts with it (`D.image.bak`), from counting.
 */
export function whereCommandLineNamesFile(
  commandLine: string,
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): number {
  const normalize =
    platform === "win32"
      ? (value: string) => value.replaceAll("\\", "/").toLowerCase()
      : (value: string) => value;
  const line = normalize(commandLine);
  const target = normalize(filePath);
  if (target.length === 0) {
    return -1;
  }

  for (let at = line.indexOf(target); at >= 0; at = line.indexOf(target, at + 1)) {
    if (isBound(line[at - 1]) && isBound(line[at + target.length])) {
      return at;
    }
  }

  return -1;
}

function realPath(filePath: string): string | undefined {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return undefined;
  }
}

/**
 * The processes running these images, each named as its image and given the
 * path as the reader built it: a VM runs image `D` when its command line names
 * `<images>/D/D.image`, as built or as its real path. When it names several
 * images, it runs the first it names: a VM's own image comes before its
 * script and the script's arguments. In image name order, then pid.
 */
export function processesOfImages(
  images: readonly ImageEntry[],
  processes: readonly NativeProcess[],
  platform: NodeJS.Platform = process.platform,
): LauncherProcess[] {
  if (processes.length === 0 || images.length === 0) {
    return [];
  }

  const spellings = images.map((image) => {
    const real = realPath(image.imagePath);
    return {
      image,
      paths: real && real !== image.imagePath ? [image.imagePath, real] : [image.imagePath],
    };
  });

  return processes
    .flatMap((process) => {
      let match: (typeof spellings)[number] | undefined;
      let matchAt = Infinity;
      for (const spelling of spellings) {
        for (const filePath of spelling.paths) {
          const at = whereCommandLineNamesFile(process.commandLine, filePath, platform);
          if (at >= 0 && at < matchAt) {
            match = spelling;
            matchAt = at;
          }
        }
      }
      return match
        ? [{ ...process, imagePath: match.image.imagePath, imageName: match.image.name }]
        : [];
    })
    .sort(
      (left, right) =>
        compareCodePoints(left.imageName, right.imageName) ||
        left.pid - right.pid,
    );
}
