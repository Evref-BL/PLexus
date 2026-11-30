/**
 * Unpacking a zip archive: a template's or a VM's. The files keep their
 * permissions, which a VM's executable needs, and symbolic links stay links,
 * which a macOS VM's libraries are.
 */
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";

const unixHost = 3;
const fileTypeMask = 0o170000;
const symbolicLink = 0o120000;

/**
 * Unpacks `archive` into `target`, which it makes. Throws why it could not,
 * naming `source`, where the archive came from. An entry that would land
 * outside `target`, and a link that leads outside it or nowhere, are refused.
 */
export async function unzip(archive: string, target: string, source: string = archive): Promise<void> {
  fs.mkdirSync(target, { recursive: true });
  const root = path.resolve(target);
  const links: Array<{ file: string; to: string }> = [];
  try {
    const zip = await openZip(archive);
    try {
      for await (const entry of entries(zip)) {
        const file = inside(root, entry.fileName);
        const mode = entry.versionMadeBy >> 8 === unixHost ? entry.externalFileAttributes >>> 16 : 0;
        if (entry.fileName.endsWith("/")) {
          fs.mkdirSync(file, { recursive: true });
        } else if ((mode & fileTypeMask) === symbolicLink) {
          links.push({ file, to: await readText(zip, entry) });
        } else {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          await pipeline(await openEntry(zip, entry), fs.createWriteStream(file));
          if ((mode & 0o777) !== 0) {
            fs.chmodSync(file, mode & 0o777);
          }
        }
      }
    } finally {
      zip.close();
    }
    // Last, so that a link's target is in place when a link cannot be made
    // and its target is copied instead.
    for (const link of links) {
      makeLink(root, link.file, link.to);
    }
    // A link's text stays inside, but a chain of them can lead out
    // (`up -> ../..`, then `out -> up/..`): only the system can say where
    // each ends.
    const realRoot = links.length === 0 ? root : fs.realpathSync.native(root);
    for (const link of links) {
      if (!isInside(realRoot, realTarget(link.file))) {
        throw new Error(`its link ${path.relative(root, link.file)} leads outside ${root}`);
      }
    }
  } catch (error) {
    throw new Error(`Could not unpack ${source}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Where an entry lands: within `root`, or refused. */
function inside(root: string, name: string): string {
  const file = path.resolve(root, name);
  if (file === root || !isInside(root, file)) {
    throw new Error(`its entry ${name} lands outside ${root}`);
  }
  return file;
}

function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

// Where a link ends, as the system resolves it; a link that ends nowhere
// would let a later write create a file wherever its text points.
function realTarget(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    throw new Error(`its link ${path.basename(file)} leads to nothing`);
  }
}

/**
 * A link whose target stays inside `root`; where links cannot be made
 * (Windows without the right), a copy of its target.
 */
function makeLink(root: string, file: string, to: string): void {
  const resolved = path.resolve(path.dirname(file), to);
  if (!isInside(root, resolved) || path.isAbsolute(to)) {
    throw new Error(`its link ${path.relative(root, file)} points outside ${root}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.rmSync(file, { force: true });
  try {
    fs.symlinkSync(to, file);
  } catch {
    fs.cpSync(resolved, file, { recursive: true, dereference: true });
  }
}

function openZip(archive: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(archive, { lazyEntries: true, autoClose: false }, (error, zip) => {
      if (error || !zip) {
        reject(error ?? new Error("it is not a zip archive"));
      } else {
        resolve(zip);
      }
    });
  });
}

async function* entries(zip: yauzl.ZipFile): AsyncGenerator<yauzl.Entry> {
  while (true) {
    const entry = await new Promise<yauzl.Entry | undefined>((resolve, reject) => {
      const cleanup = () => {
        zip.off("entry", onEntry);
        zip.off("end", onEnd);
        zip.off("error", onError);
      };
      const onEntry = (value: yauzl.Entry) => {
        cleanup();
        resolve(value);
      };
      const onEnd = () => {
        cleanup();
        resolve(undefined);
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      zip.on("entry", onEntry);
      zip.on("end", onEnd);
      zip.on("error", onError);
      zip.readEntry();
    });
    if (entry === undefined) {
      return;
    }
    yield entry;
  }
}

function openEntry(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(error ?? new Error(`its entry ${entry.fileName} cannot be read`));
      } else {
        resolve(stream);
      }
    });
  });
}

async function readText(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of await openEntry(zip, entry)) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
