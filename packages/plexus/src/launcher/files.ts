/**
 * Moving and removing what PLexus unpacked. On Windows a file just written is
 * often held a moment by another program (an antivirus, the indexer), which
 * makes renaming or removing its directory fail with EPERM, EACCES or EBUSY.
 */
import fs from "node:fs";

const heldCodes = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Renames `from` to `to`, retrying on Windows while a file of it is held. */
export async function renameRetrying(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      // A target that exists is no file being held: renaming onto it fails for good.
      if (process.platform !== "win32" || attempt >= 20 || !heldCodes.has(code) || fs.existsSync(to)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(100 * attempt, 1_000)));
    }
  }
}

/**
 * Removes a directory PLexus made for itself. One it cannot remove is left
 * for the sweep of leftovers, whose owned name it has.
 */
export function removeQuietly(directory: string): void {
  try {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Left for the sweep.
  }
}
