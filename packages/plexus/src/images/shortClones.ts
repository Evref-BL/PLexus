/**
 * Windows refuses a path longer than 260 characters to what does not ask for
 * more, as Iceberg's libgit2 does not. The clones a load of MCP makes hold
 * long paths of their own, and in the image being built they would come after
 * the home's, so on Windows they are made in a directory with a short path
 * instead, which goes once MCP is loaded.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tmpRoot } from "../home.js";
import { ownedName } from "./store.js";

const prefix = "plexus-";

/** Whether an entry of the system's temporary directory is one of these. */
export function isClonesDirectory(entry: string): boolean {
  return /^plexus-\d+-[0-9a-f]{8}$/.test(entry);
}

/** Where they are made on Windows: in the home's own tmp, or the system's when its path is shorter. */
export function clonesRoot(home: string, temp = os.tmpdir()): string {
  const own = tmpRoot(home);
  return temp.length < own.length ? temp : own;
}

/** A new directory to clone into, or nothing where the clones may stay with the image. */
export function newClonesDirectory(
  home: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") {
    return undefined;
  }
  const dir = ownedName(path.join(clonesRoot(home), prefix));
  try {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    // The image's own directory serves, as long as the home's path is short.
    return undefined;
  }
}
