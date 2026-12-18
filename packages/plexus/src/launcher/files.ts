/**
 * Files as PLexus handles them: moving and removing what it unpacked, and
 * the real path of one. On Windows a file just written is often held a moment
 * by another program (an antivirus, the indexer). Windows also holds a
 * directory for a moment after a process that ran in it ends. Renaming or
 * removing the directory then fails with EPERM, EACCES or EBUSY.
 */
import fs from "node:fs";
import path from "node:path";

const heldCodes = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Renames `from` to `to`, retrying on Windows while it or a file of it is held. */
export async function renameRetrying(
  from: string,
  to: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      // A target that exists is no file being held: renaming onto it fails for good.
      if (platform !== "win32" || attempt >= 20 || !heldCodes.has(code) || fs.existsSync(to)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(100 * attempt, 1_000)));
    }
  }
}

/**
 * Removes a directory named after the process that owns it, trying again for
 * a moment while it is held. One it cannot remove is left for the sweep of
 * leftovers, which finds it by that name.
 */
export async function removeQuietly(directory: string): Promise<void> {
  try {
    // Node 22's rmSync gives up on a held directory at once; this tries again.
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Left for the sweep.
  }
}

/** The file's path with its links resolved, or as given, made absolute, when it is not there. */
export function realPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}
