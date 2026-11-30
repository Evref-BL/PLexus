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
import type { CatalogTemplate } from "./models.js";
import { unzip } from "./unzip.js";
import { imageVmId, slotVersion } from "./vms.js";

/**
 * Makes image `image` in `imagesDir` from `template`, downloading and
 * unpacking it in `staging`, a directory that does not exist yet, on the same
 * file system. Throws why it could not; nothing is left in the store then,
 * and `staging` is removed either way.
 */
export async function createImageFromTemplate(
  imagesDir: string,
  image: string,
  template: CatalogTemplate,
  staging: string,
): Promise<void> {
  const directory = path.join(imagesDir, image);
  if (fs.existsSync(directory)) {
    throw new Error(`The store already holds ${directory}.`);
  }

  const archive = path.join(staging, "template.zip");
  const unpacked = path.join(staging, "unpacked");
  try {
    fs.mkdirSync(imagesDir, { recursive: true });
    await download(template.url, archive);
    await unzip(archive, unpacked);
    fs.rmSync(archive, { force: true });

    const content = contentRoot(unpacked, template);
    const imageFile = singleImageFile(content, template);
    const base = imageFile.slice(0, -".image".length);
    fs.renameSync(path.join(content, imageFile), path.join(content, `${image}.image`));
    const changes = path.join(content, `${base}.changes`);
    if (fs.existsSync(changes)) {
      fs.renameSync(changes, path.join(content, `${image}.changes`));
    } else {
      fs.writeFileSync(path.join(content, `${image}.changes`), "");
    }
    writePharoVersion(content, template);
    fs.writeFileSync(path.join(content, "meta-inf.ston"), metaInf(template), "utf8");

    fs.renameSync(content, directory);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** The folder of the archive that holds its files: its top, or its one folder. */
function contentRoot(unpacked: string, template: CatalogTemplate): string {
  const top = fs.readdirSync(unpacked, { withFileTypes: true }).filter((entry) => !isMacMetadata(entry.name));
  if (top.some((entry) => entry.isFile() && entry.name.endsWith(".image"))) {
    return unpacked;
  }
  const folders = top.filter((entry) => entry.isDirectory());
  if (folders.length === 1) {
    return path.join(unpacked, folders[0].name);
  }
  throw new Error(`The archive of ${template.name} (${template.url}) holds no .image file.`);
}

function singleImageFile(content: string, template: CatalogTemplate): string {
  const images = fs.readdirSync(content).filter((name) => name.endsWith(".image"));
  if (images.length !== 1) {
    throw new Error(
      images.length === 0
        ? `The archive of ${template.name} (${template.url}) holds no .image file.`
        : `The archive of ${template.name} (${template.url}) holds ${images.length} .image files: ${images.join(", ")}.`,
    );
  }
  return images[0];
}

// What a macOS zip adds beside the files: `__MACOSX/` and `._name`.
function isMacMetadata(name: string): boolean {
  return name === "__MACOSX" || name.startsWith("._");
}

function writePharoVersion(content: string, template: CatalogTemplate): void {
  const file = path.join(content, "pharo.version");
  if (fs.existsSync(file)) {
    return;
  }
  const vmId = imageVmId({
    name: "",
    imagePath: "",
    modified: "",
    template: { name: template.name, url: template.url },
  });
  const version = vmId === undefined ? undefined : slotVersion(vmId);
  if (version !== undefined) {
    fs.writeFileSync(file, version, "utf8");
  }
}

function metaInf(template: CatalogTemplate): string {
  const ston = (value: string) => `'${value.replaceAll("'", "''")}'`;
  return [
    "PhLImage {",
    "\t#originTemplate : PhLRemoteTemplate {",
    `\t\t#name : ${ston(template.name)},`,
    `\t\t#url : URL [ ${ston(template.url)} ]`,
    "\t}",
    "}",
  ].join("\n");
}
