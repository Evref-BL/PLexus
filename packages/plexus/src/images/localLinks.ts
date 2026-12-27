/**
 * Short paths to the images' local directories, on Windows.
 *
 * Iceberg clones into `pharo-local`, in the image's directory. Its libgit2
 * refuses a path of more than 260 characters, and the longest file or branch
 * of a project comes after the home, the scope and the image's name, there
 * twice as long as in a checkout. So an image runs with its local directory
 * reached through a link: `<home>/l/<hash>`, a junction, which needs no right
 * of the user's, to the image's own `pharo-local`.
 *
 * The clones stay in the image's directory, and are copied and deleted with
 * it. Nothing depends on the link once the image is stopped: Iceberg keeps
 * the location of a clone relative to the local directory, whatever that is,
 * and the start script says which it is for one run (`useLocalLink`). The
 * link's name depends on the image's alone, so that a full path a tool kept
 * stays right from a run to the next.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { linksRoot, storeRoot } from "../home.js";
import { canonicalPath } from "./names.js";

/** The name of an image's local directory, in its own. */
export const localDirectoryName = "pharo-local";

/**
 * The link to an image's local directory, made when it is not there, or
 * nothing where the image needs none or the disk holds none: the image then
 * uses its local directory by its own path.
 */
export function localLink(
  home: string,
  imageDir: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") {
    return undefined;
  }
  const link = linkOf(home, imageDir);
  const local = path.join(imageDir, localDirectoryName);
  try {
    fs.mkdirSync(local, { recursive: true });
    fs.mkdirSync(linksRoot(home), { recursive: true });
    const target = targetOf(link);
    if (target !== undefined) {
      if (samePath(target, local)) {
        return link;
      }
      if (fs.existsSync(target) && samePath(path.dirname(path.dirname(target)), storeRoot(home))) {
        // Two names of one hash: the link is the other image's.
        return undefined;
      }
      // It led to an image that is gone, or to this one before the home moved.
      fs.unlinkSync(link);
    }
    fs.symlinkSync(local, link, "junction");
    return link;
  } catch {
    // A disk without links, or something else in its place.
    return undefined;
  }
}

/**
 * The link an image of a store ran with, if it has one: for an image given by
 * its directory, which may be of another home.
 */
export function existingLocalLink(imageDir: string): string | undefined {
  const link = linkOf(path.resolve(imageDir, "..", "..", ".."), imageDir);
  const target = targetOf(link);
  return target !== undefined && samePath(target, path.join(imageDir, localDirectoryName)) ? link : undefined;
}

/**
 * Removes the links that lead nowhere, their images being gone. Only the
 * link goes, whatever it leads to. One that cannot go is left for the next
 * time.
 */
export function removeDeadLinks(home: string): void {
  const root = linksRoot(home);
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    const link = path.join(root, entry);
    const target = targetOf(link);
    if (target !== undefined && !fs.existsSync(target)) {
      try {
        fs.unlinkSync(link);
      } catch {
        // Held, or removed meanwhile.
      }
    }
  }
}

function linkOf(home: string, imageDir: string): string {
  const name = path.basename(imageDir).toLowerCase();
  return path.join(linksRoot(home), crypto.createHash("sha256").update(name).digest("hex").slice(0, 8));
}

/** Where a link leads, or nothing for what is no link or is not there. */
function targetOf(link: string): string | undefined {
  try {
    return path.resolve(path.dirname(link), fs.readlinkSync(link));
  } catch {
    return undefined;
  }
}

function samePath(left: string, right: string): boolean {
  return canonicalPath(left) === canonicalPath(right);
}
