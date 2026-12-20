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
import { realPath } from "./files.js";
import type { ImageRecord, LauncherProcess } from "./models.js";
import type { NativeProcess } from "./processTools.js";
import {
  firstObjectOpen,
  listElements,
  objectFields,
  stonFields,
  stringValue,
  urlValue,
} from "./ston.js";

/** An image of the store: its name and its files. */
interface ImageEntry {
  name: string;
  directory: string;
  imagePath: string;
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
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

/** The image directory `name` of the images directory holds, if it holds one. */
export function readImageDirectory(imagesDir: string, name: string): ImageEntry | undefined {
  const directory = path.join(imagesDir, name);
  const imagePath = path.join(directory, `${name}.image`);
  return isFile(imagePath) && isFile(path.join(directory, `${name}.changes`))
    ? { name, directory, imagePath }
    : undefined;
}

/**
 * The images of the images directory. A hidden directory is skipped, which
 * the Launcher does not do: no image name starts with a dot.
 */
export function scanImages(imagesDir: string): ImageEntry[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(imagesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (
      entry.name.startsWith(".") ||
      !(entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(path.join(imagesDir, entry.name))))
    ) {
      return [];
    }
    const image = readImageDirectory(imagesDir, entry.name);
    return image === undefined ? [] : [image];
  });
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
function readMetaInf(source: string): MetaInf {
  const open = firstObjectOpen(source);
  if (open < 0) {
    return {};
  }

  const fields = stonFields(source, open);
  const template = objectFields(fields.get("originTemplate"));
  const templateName = nonEmpty(stringValue(template?.get("name")));
  const templateUrl = nonEmpty(urlValue(template?.get("url")));
  // The configuration Pharo Launcher launches with: its `Default` one.
  const configurations = listElements(fields.get("launchConfigurations")).flatMap((element) => {
    const configuration = objectFields(element);
    return configuration === undefined ? [] : [configuration];
  });
  const launchedWith =
    configurations.find((configuration) => stringValue(configuration.get("name")) === "Default") ??
    configurations[0];
  const vm = objectFields(launchedWith?.get("vm"));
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
function headerArchitecture(imagePath: string): "64" | "32" | undefined {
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
 * The Pharo version the sources files of a directory name, as pharo.version
 * writes it: `Pharo9.0-64bit-e1bb0fb.sources` gives "90". Every Pharo since 7
 * names its sources so; an image from get.pharo.org has them but no
 * pharo.version. Sources of two versions name none.
 */
function sourcesPharoVersion(directory: string): string | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return undefined;
  }
  const versions = new Set(
    names.flatMap((name) => {
      const match = /^Pharo(\d+)\.(\d)-.*\.sources$/i.exec(name);
      return match ? [`${match[1]}${match[2]}`] : [];
    }),
  );
  return versions.size === 1 ? [...versions][0] : undefined;
}

/**
 * What an image's files say of it: its meta-inf.ston, its pharo.version, else
 * its sources' name, and its header. A missing or unreadable file leaves its
 * fields out.
 */
export function readImageRecord(entry: ImageEntry): ImageRecord {
  const metaInfSource = readTextFile(path.join(entry.directory, "meta-inf.ston"));
  const metaInf = metaInfSource === undefined ? {} : readMetaInf(metaInfSource);
  const pharoVersion = pharoVersionText(
    metaInf.pharoVersion ??
      nonEmpty(readTextFile(path.join(entry.directory, "pharo.version"))?.trim()) ??
      sourcesPharoVersion(entry.directory),
  );
  const architecture =
    asArchitecture(metaInf.architecture) ?? headerArchitecture(entry.imagePath);

  return {
    name: entry.name,
    ...(pharoVersion ? { pharoVersion } : {}),
    ...(architecture ? { architecture } : {}),
    ...(metaInf.template ? { template: metaInf.template } : {}),
    ...(metaInf.vmId ? { vmId: metaInf.vmId } : {}),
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

/**
 * The processes running these images, each named as its image and given the
 * path as the reader built it: a VM runs image `D` when its command line names
 * `<images>/D/D.image`, as built or as its real path. When it names several
 * images, it runs the first it names: a VM's own image comes before its
 * script and the script's arguments.
 */
export function processesOfImages(
  images: readonly ImageEntry[],
  processes: readonly NativeProcess[],
  platform: NodeJS.Platform = process.platform,
): LauncherProcess[] {
  const spellings = images.map((image) => {
    const real = realPath(image.imagePath);
    return {
      image,
      paths: real !== image.imagePath ? [image.imagePath, real] : [image.imagePath],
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
      return match ? [{ ...process, imagePath: match.image.imagePath }] : [];
    })
    .sort((left, right) => left.pid - right.pid);
}
