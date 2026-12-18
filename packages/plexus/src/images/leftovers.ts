import fs from "node:fs";
import path from "node:path";
import { basesRoot, storeRoot, tmpRoot } from "../home.js";
import { buildPrefix } from "./names.js";
import { isPidAlive, ownerOf, removeDirectory } from "./store.js";

/**
 * Remove what a PLexus that was killed left: builds in the store, which no
 * list shows and which weigh gigabytes, what it was removing beside the store
 * or the bases when they are on another volume than tmp, and what it was
 * assembling or removing in tmp. Each is named after the process that made
 * it, so what belongs to a process that is gone goes, and a running one keeps
 * its own. Nothing here fails the caller: what cannot go now is tried again
 * next time.
 */
export async function removeLeftovers(home: string): Promise<void> {
  for (const root of [storeRoot(home), basesRoot(home)]) {
    // A VM that a killed create left may still run in its build: the sweep
    // does not wait for it.
    await removeOrphans(root, (entry) => entry.startsWith(buildPrefix), (dir) =>
      removeDirectory(home, dir, { wait: false }),
    );
  }
  await removeOrphans(tmpRoot(home), () => true, (entry) =>
    fs.rmSync(entry, { recursive: true, force: true }),
  );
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
