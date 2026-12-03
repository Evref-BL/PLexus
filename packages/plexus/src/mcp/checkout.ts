import { existsSync } from "node:fs";
import path from "node:path";

/**
 * The root of the git checkout holding `directory`, as git finds it: the
 * nearest directory, it or one above it, with a `.git` entry, a directory in
 * a clone and a file in a linked worktree. None outside any checkout.
 */
export function checkoutHolding(directory: string): string | undefined {
  let current = path.resolve(directory);
  for (;;) {
    if (existsSync(path.join(current, ".git"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}
