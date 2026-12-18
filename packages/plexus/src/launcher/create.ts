/**
 * Making an image from a template of the catalog: its zip archive, unpacked
 * into a directory of the store named as the image, whose image and changes
 * files take that name. The directory appears only once it is whole.
 *
 * An archive holds one `.image`, its `.changes`, the `.sources` it reads and
 * a `pharo.version`, at its top or in one folder (Moose's). The directory
 * gets them, `meta-inf.ston` recording the template as Pharo Launcher records
 * it, and `pharo.version` from the template when the archive has none, since
 * the VM is chosen by it.
 */
import fs from "node:fs";
import path from "node:path";
import { download } from "./download.js";
import { removeQuietly, renameRetrying } from "./files.js";
import type { CatalogTemplate } from "./models.js";
import { stonString } from "./ston.js";
import { unzip } from "./unzip.js";
import { versionFromTemplate } from "./vms.js";

/**
 * Makes image `image` in `imagesDir` from `template`, downloading and
 * unpacking it in `staging`, a directory that does not exist yet, on the same
 * file system, and answers which build of the archive it got. Throws why it
 * could not; nothing is left in the store then, and `staging` is removed
 * either way.
 */
export async function createImageFromTemplate(
  imagesDir: string,
  image: string,
  template: CatalogTemplate,
  staging: string,
): Promise<{ build?: string }> {
  const directory = path.join(imagesDir, image);
  if (fs.existsSync(directory)) {
    throw new Error(`The store already holds ${directory}.`);
  }

  const archive = path.join(staging, "template.zip");
  const unpacked = path.join(staging, "unpacked");
  try {
    fs.mkdirSync(imagesDir, { recursive: true });
    const { build } = await download(template.url, archive);
    await unzip(archive, unpacked, template.url);

    const { content, imageFile } = imageOf(unpacked, template);
    const base = imageFile.slice(0, -".image".length);
    fs.renameSync(path.join(content, imageFile), path.join(content, `${image}.image`));
    const changes = path.join(content, `${base}.changes`);
    if (fs.existsSync(changes)) {
      fs.renameSync(changes, path.join(content, `${image}.changes`));
    } else {
      fs.writeFileSync(path.join(content, `${image}.changes`), "");
    }
    writePharoVersion(content, template);
    writeOwnFile(path.join(content, "meta-inf.ston"), metaInf(template));

    await renameRetrying(content, directory);
    return build === undefined ? {} : { build };
  } finally {
    await removeQuietly(staging);
  }
}

/** The folder of the archive that holds its image, its top or its one folder, and that image's file. */
function imageOf(unpacked: string, template: CatalogTemplate): { content: string; imageFile: string } {
  let content = unpacked;
  let images = imageFiles(unpacked);
  if (images.length === 0) {
    const folders = fs
      .readdirSync(unpacked, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !isMacMetadata(entry.name));
    if (folders.length === 1) {
      content = path.join(unpacked, folders[0].name);
      images = imageFiles(content);
    }
  }
  if (images.length !== 1) {
    const archive = `The archive of ${template.name} (${template.url})`;
    throw new Error(
      images.length === 0
        ? `${archive} holds no .image file.`
        : `${archive} holds ${images.length} .image files: ${images.join(", ")}.`,
    );
  }
  return { content, imageFile: images[0] };
}

function imageFiles(directory: string): string[] {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".image") && !isMacMetadata(entry.name))
    .map((entry) => entry.name)
    .sort();
}

// What a macOS zip adds beside the files: `__MACOSX/` and `._name`.
function isMacMetadata(name: string): boolean {
  return name === "__MACOSX" || name.startsWith("._");
}

// The VM is chosen by it: the template's version when the archive has none.
function writePharoVersion(content: string, template: CatalogTemplate): void {
  const file = path.join(content, "pharo.version");
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    return;
  }
  const version = versionFromTemplate(template);
  if (version !== undefined) {
    writeOwnFile(file, version);
  }
}

// Written in place of whatever the archive held there, a link included.
function writeOwnFile(file: string, content: string): void {
  fs.rmSync(file, { recursive: true, force: true });
  fs.writeFileSync(file, content, "utf8");
}

function metaInf(template: CatalogTemplate): string {
  return [
    "PhLImage {",
    "\t#originTemplate : PhLRemoteTemplate {",
    `\t\t#name : ${stonString(template.name)},`,
    `\t\t#url : URL [ ${stonString(template.url)} ]`,
    "\t}",
    "}",
  ].join("\n");
}
