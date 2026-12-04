import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PlexusError } from "../errors.js";

const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// The first dash of a disk name ends its scope. A scope that could hold one
// would make `shop-api-dev` both image `api-dev` of `shop` and image `dev` of
// `shop-api`, and each scope would list, stop and delete the other's.
const scopePattern = /^[A-Za-z0-9][A-Za-z0-9._]{0,63}$/;

/** The disk names of bases being built, which share the store with images. */
export const buildPrefix = "plexus-build-";

function check(value: unknown, what: string): string {
  if (typeof value !== "string" || !namePattern.test(value)) {
    throw new PlexusError(
      "invalid-name",
      `${what} ${JSON.stringify(value)} is not valid: use 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or a digit.`,
    );
  }
  return value;
}

/**
 * The scope a caller gave, or nothing for none. An empty scope is refused
 * rather than read as none, since none reaches every image in the store.
 */
export function checkScope(scope: unknown): string | undefined {
  if (scope === undefined) {
    return undefined;
  }
  if (typeof scope !== "string" || !scopePattern.test(scope)) {
    throw new PlexusError(
      "invalid-name",
      `Scope ${JSON.stringify(scope)} is not valid: use 1 to 64 letters, digits, dots or underscores, starting with a letter or a digit. A dash separates the scope from the image name, so a scope holds none.`,
    );
  }
  return scope;
}

/** How long a project's hash is, in hex digits. */
const hashDigits = 8;

/**
 * The scope of a project: its directory's name, cleaned up as
 * `earlierScopeOfProject` does and cut to leave room, then a dot and a hash
 * of the directory's canonical path. Two directories of the same name are two
 * scopes; the same directory is one, however it is spelled.
 */
export function scopeOfProject(directory: string): string {
  const name = cleanName(path.basename(path.resolve(directory)), 64 - 1 - hashDigits);
  const hash = crypto.createHash("sha256").update(canonicalPath(directory)).digest("hex").slice(0, hashDigits);
  return `${name}.${hash}`;
}

/**
 * The scope a project had before its path counted: its directory's name,
 * with each run of characters a scope cannot hold made one `_`, leading ones
 * dropped, cut to 64 and trailing `_` dropped; `default` when nothing is
 * left. Directories of the same name share it, so a project still reaches the
 * images it made there, and makes none there any more.
 */
export function earlierScopeOfProject(directory: string): string {
  return cleanName(path.basename(path.resolve(directory)), 64);
}

function cleanName(name: string, length: number): string {
  const cleaned = name
    .replace(/[^A-Za-z0-9._]+/g, "_")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, length)
    .replace(/_+$/, "");
  return cleaned || "default";
}

/**
 * The directory's path as the file system finds it: the real path of its
 * nearest existing directory, links resolved, with the rest joined on, so
 * that a project whose directory is gone still has the scope it had. In
 * lower case where case does not count in a path.
 */
export function canonicalPath(directory: string): string {
  let existing = path.resolve(directory);
  const rest: string[] = [];
  let real: string | undefined;
  while (real === undefined) {
    try {
      real = fs.realpathSync.native(existing);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) {
        real = existing;
      } else {
        rest.unshift(path.basename(existing));
        existing = parent;
      }
    }
  }
  const canonical = path.join(real, ...rest);
  return process.platform === "darwin" || process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

/**
 * The scopes of the store's images that a bare project name names: that
 * scope itself, and the scopes of every project of that name, in any case.
 */
export function scopesNamed(name: string, scopes: Iterable<string>): string[] {
  const lower = name.toLowerCase();
  const hashed = new RegExp(`^${lower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[0-9a-f]{${hashDigits}}$`);
  const found = new Map<string, string>();
  for (const scope of scopes) {
    const key = scope.toLowerCase();
    if (key === lower || hashed.test(key)) {
      found.set(key, found.get(key) ?? scope);
    }
  }
  return [...found.values()].sort();
}

/** The directory and file base name of an image in the store. */
export function diskName(name: unknown, scope: string | undefined): string {
  const checked = check(name, "Image name");
  const disk = scope === undefined ? checked : `${scope}-${checked}`;
  if (startsWithIgnoringCase(disk, buildPrefix)) {
    throw new PlexusError(
      "invalid-name",
      `Image name ${JSON.stringify(checked)} is not valid: ${buildPrefix} names the bases PLexus builds.`,
    );
  }
  return disk;
}

/**
 * The name a directory of the store answers to in this scope, or nothing
 * when it is out of scope or is not an image's. Case is ignored, as macOS
 * and Windows ignore it in a path: there, `Shop-dev` is the directory
 * `shop-dev` is, so scopes `Shop` and `shop` are one scope on every system.
 */
export function nameOfDisk(disk: string, scope: string | undefined): string | undefined {
  if (startsWithIgnoringCase(disk, buildPrefix)) {
    return undefined;
  }
  if (scope === undefined) {
    return disk;
  }
  const prefix = `${scope}-`;
  return startsWithIgnoringCase(disk, prefix) && disk.length > prefix.length
    ? disk.slice(prefix.length)
    : undefined;
}

/**
 * The scope and name of an image's directory, split at its first dash, or
 * nothing for a directory that names no scope.
 */
export function scopeOfDisk(disk: string): { scope: string; name: string } | undefined {
  const dash = disk.indexOf("-");
  return dash < 1 || dash === disk.length - 1 || startsWithIgnoringCase(disk, buildPrefix)
    ? undefined
    : { scope: disk.slice(0, dash), name: disk.slice(dash + 1) };
}

function startsWithIgnoringCase(text: string, prefix: string): boolean {
  return text.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase();
}
