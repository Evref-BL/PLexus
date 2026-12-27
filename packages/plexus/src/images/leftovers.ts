import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { basesRoot, storeRoot, tmpRoot } from "../home.js";
import { removeDeadLinks } from "./localLinks.js";
import { buildPrefix } from "./names.js";
import { isClonesDirectory } from "./shortClones.js";
import { isPidAlive, ownerOf, removeDirectory } from "./store.js";

/**
 * Remove what a PLexus that was killed left: builds in the store, which no
 * list shows and which weigh gigabytes, what it was removing beside the store
 * or the bases when they are on another volume than tmp, what it was
 * assembling or removing in tmp, and on Windows what it was cloning in the
 * system's temporary directory. Each is named after the process that made
 * it, so what belongs to a process that is gone goes, and a running one keeps
 * its own. On Windows, the links to the local directories of images that are
 * gone go too. Nothing here fails the caller: what cannot go now is tried
 * again next time.
 */
export async function removeLeftovers(home: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  for (const root of [storeRoot(home), basesRoot(home)]) {
    // A VM that a killed create left may still run in its build: the sweep
    // does not wait for it.
    await removeOrphans(root, (entry) => entry.startsWith(buildPrefix), (dir) =>
      removeDirectory(home, dir, { wait: false }),
    );
  }
  const remove = (entry: string) => fs.rmSync(entry, { recursive: true, force: true });
  await removeOrphans(tmpRoot(home), () => true, remove);
  if (platform === "win32") {
    removeDeadLinks(home);
    await removeOrphans(os.tmpdir(), isClonesDirectory, remove);
  }
}

async function removeOrphans(
  root: string,
  candidate: (entry: string) => boolean,
  remove: (entry: string) => void | Promise<void>,
): Promise<void> {
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    const owner = ownerOf(entry);
    if (!candidate(entry) || owner === undefined || isPidAlive(owner)) {
      continue;
    }
    try {
      await remove(path.join(root, entry));
    } catch {
      // A file held open, as Windows keeps them: the next create tries again.
    }
  }
}
