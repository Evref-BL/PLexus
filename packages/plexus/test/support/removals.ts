import fs from "node:fs";
import path from "node:path";
import { vi } from "vitest";
import { tmpRoot } from "../../src/home.js";

/**
 * Has every rename of a directory into tmp fail, as a removal out of the store
 * does, with an error no system tries again. Answers how to undo it.
 */
export function removalsFail(home: string): () => void {
  const rename = fs.renameSync.bind(fs);
  const spy = vi.spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
    if (path.dirname(String(to)) === tmpRoot(home)) {
      throw Object.assign(new Error(`EIO: i/o error, rename '${String(from)}'`), { code: "EIO" });
    }
    rename(from, to);
  }) as typeof fs.renameSync);
  return () => spy.mockRestore();
}
