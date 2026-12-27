/**
 * A base is a template with the pinned MCP loaded and saved, so that a create
 * copies it in seconds instead of loading MCP for minutes. It is a directory
 * of `<home>/bases/shared` named after its template, category, pin and
 * whether it holds MCP's `Telemetry` group, built under a temporary name and
 * renamed when complete: its existence is its record. Beside it,
 * `<key>.used` says when a create last copied it.
 *
 * Releases of PLexus with other pins share the home, as when an agent host
 * runs an older one beside a newer, so a base goes only once no create has
 * used it for a while, whatever its pin (see `evictBases`).
 *
 * `<key>.build` says which build of the template's archive the base was made
 * from, when its server said. A base of a template that follows its builds
 * (`followsBuilds`) is built again when the archive changes, and any base
 * when a create asks for a fresh one; the new one is built beside it and
 * swapped in once whole.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as texts from "../answers/texts.js";
import { PlexusError } from "../errors.js";
import { basesRoot, storeRoot, tmpRoot } from "../home.js";
import type { ImageTelemetry } from "../types.js";
import type { ImagesContext } from "./context.js";
import { buildPrefix } from "./names.js";
import { createFromTemplate, prepare } from "./prepare.js";
import { followsBuilds } from "./templates.js";
import { removeQuietly, renameRetrying } from "../launcher/files.js";
import {
  filesOfDirectory,
  isFile,
  moveOut,
  ownedName,
  removeAfterFailure,
  removeDirectory,
  type ImageFiles,
} from "./store.js";

const baseFileName = "base";

export function baseKey(template: string, category: string, pin: string, telemetry = false): string {
  const slug = template
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
    .replace(/-$/, "");
  const hash = crypto
    .createHash("sha1")
    .update(`${category}\n${template}`)
    .digest("hex")
    .slice(0, 8);
  // The pin ends every key, as it did when bases were removed by pin.
  return `${slug}-${hash}${telemetry ? "-telemetry" : ""}-mcp-${pin}`;
}

/**
 * Where an image is made from a template before it is what it is for: in the
 * store, where the launcher makes images, under a name no image can have and
 * that says which process owns it.
 */
export function newBuild(context: ImagesContext, name: string): ImageFiles {
  return filesOfDirectory(ownedName(path.join(storeRoot(context.home), buildPrefix)), name);
}

/**
 * How long a telemetry base that failed to build is not tried again, while
 * creates copy the base without it. Trying loads MCP and its `Telemetry`
 * group from the network, minutes that the create waits; whatever failed,
 * an offline machine or a group that does not load on that Pharo, rarely
 * mends within the hour. A day keeps that cost to one create a day, and a new
 * pin, which may fix the load, is tried at once.
 */
export const failedTelemetryBaseRetryMs = 24 * 60 * 60_000;

/**
 * The base for this template, built first when there is none. `built` says
 * whether this call built the one it answers, and `telemetry` whether the
 * images copied from it can record their calls. With telemetry it is the
 * base that holds MCP's `Telemetry` group, a base of its own, unless that one
 * cannot be built: telemetry never fails a create, so the base without it
 * serves, and `telemetry` says why its images record nothing. A telemetry
 * base that failed while the plain one served is remembered with why, and not
 * tried again until `failedTelemetryBaseRetryMs` has passed.
 *
 * A base kept is built again when `fresh` asks, or when the template follows
 * its builds and its archive's server names another build than the base's.
 * A rebuild that fails leaves the base as it was, and the create copies it:
 * `older` says why it is not the current build.
 */
export async function ensureBase(
  context: ImagesContext,
  template: { name: string; category: string },
  pin: string,
  options: { fresh?: boolean } = {},
): Promise<Base & { telemetry: ImageTelemetry }> {
  const archive = followsBuilds(template.name)
    ? await context.launcher().templateBuild({ template: template.name, category: template.category })
    : undefined;
  const renewal: Renewal = { fresh: options.fresh === true, ...(archive === undefined ? {} : { archive }) };
  if (!context.telemetry) {
    return { ...(await ensureBaseHolding(context, template, pin, false, renewal)), telemetry: { on: false, reason: "not-asked" } };
  }
  const record = failureRecord(context.home, baseKey(template.name, template.category, pin, true));
  const failure = readFailure(record);
  if (failure !== undefined && context.now() - failure.at < failedTelemetryBaseRetryMs) {
    return { ...(await ensureBaseHolding(context, template, pin, false, renewal)), telemetry: baseFailed(failure.detail) };
  }
  try {
    const base = await ensureBaseHolding(context, template, pin, true, renewal);
    fs.rmSync(record, { force: true });
    return { ...base, telemetry: { on: true } };
  } catch (error) {
    const base = await ensureBaseHolding(context, template, pin, false, renewal);
    const detail = failureDetail(error);
    writeFailure(record, context.now(), detail);
    return { ...base, telemetry: baseFailed(detail) };
  }
}

function baseFailed(detail: string | undefined): ImageTelemetry {
  return { on: false, reason: "base-failed", ...(detail ? { detail } : {}) };
}

/** The longest a failure's own words are kept: a VM's output can run to pages. */
const detailLength = 300;

/** What a failure said, on one line, after the line saying which base failed. */
function failureDetail(error: unknown): string {
  const lines = (error instanceof Error ? error.message : String(error)).split(/\r?\n/);
  const said = error instanceof PlexusError && lines.length > 1 ? lines.slice(1) : lines;
  const text = said.join(" ").replace(/\s+/g, " ").trim();
  return text.length > detailLength ? `${text.slice(0, detailLength)}…` : text;
}

/** Where a base's failure to build is recorded: a file beside the bases. */
function failureRecord(home: string, key: string): string {
  return path.join(basesRoot(home), `${key}${failedSuffix}`);
}

const failedSuffix = ".failed";
const usedSuffix = ".used";
const buildSuffix = ".build";
const rebuildFailedSuffix = ".build-failed";

/** When the base failed, on the record's first line, and why, on its second. */
function readFailure(file: string): { at: number; detail?: string } | undefined {
  try {
    const [first, detail] = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const at = Number(first.trim());
    return Number.isFinite(at) ? { at, ...(detail?.trim() ? { detail: detail.trim() } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

function writeFailure(file: string, at: number, detail: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${at}\n${detail}\n`, "utf8");
  } catch {
    // Not remembered: the next create tries again.
  }
}

/** A base to copy: whether this create built it, and why it is not the current build when a rebuild failed. */
interface Base {
  dir: string;
  built: boolean;
  older?: string;
}

/** What a create asks of a base kept: built again (`fresh`), or as the build of its archive the server names now. */
interface Renewal {
  fresh: boolean;
  archive?: string;
}

async function ensureBaseHolding(
  context: ImagesContext,
  template: { name: string; category: string },
  pin: string,
  telemetry: boolean,
  renewal: Renewal,
): Promise<Base> {
  const key = baseKey(template.name, template.category, pin, telemetry);
  const dir = path.join(basesRoot(context.home), key);
  const isBase = () => isFile(path.join(dir, `${baseFileName}.image`));
  const copied = async (base: Base): Promise<Base> => {
    used(context, key);
    await evictBases(context);
    return base;
  };
  if (isBase()) {
    const stale = staleness(context.home, key, renewal);
    if (stale.renew !== true) {
      return copied({ dir, built: false, ...(stale.older === undefined ? {} : { older: stale.older }) });
    }
    const began = directoryIdentity(dir);
    const progress = { built: false };
    try {
      await buildBase(context, template, pin, telemetry, key, { replace: true, isBase, progress });
    } catch (error) {
      if (!isBase()) {
        // No base is left to copy instead.
        throw error;
      }
      if (directoryIdentity(dir) !== began) {
        // Another create put a new base in place meanwhile.
        return copied({ dir, built: false });
      }
      const older = failureDetail(error);
      // A build that finished but could not take the base's place says
      // nothing of the archive: the next create tries again.
      if (renewal.archive !== undefined && !progress.built) {
        writeRebuildFailure(context.home, key, renewal.archive, older);
      }
      return copied({ dir, built: false, older });
    }
    return copied({ dir, built: true });
  }
  await buildBase(context, template, pin, telemetry, key, { replace: false, isBase });
  return copied({ dir, built: true });
}

/**
 * Whether a base kept is built again: when `fresh` asks, or when the server
 * names another build of the archive than the base's and than one a rebuild
 * already failed on. Not built again for that failure, the base is `older`.
 */
function staleness(home: string, key: string, renewal: Renewal): { renew?: true; older?: string } {
  if (renewal.fresh) {
    return { renew: true };
  }
  if (renewal.archive === undefined || renewal.archive === readLine(buildRecord(home, key))) {
    return {};
  }
  const failed = readRebuildFailure(home, key);
  return failed?.archive === renewal.archive ? { older: failed.detail } : { renew: true };
}

/**
 * Builds the base under a temporary name and puts it in place, then records
 * which build of the archive it holds. To `replace` a base, it moves that one
 * out first. Otherwise a base another create put in place meanwhile is as
 * good, and stays.
 */
async function buildBase(
  context: ImagesContext,
  template: { name: string; category: string },
  pin: string,
  telemetry: boolean,
  key: string,
  {
    replace,
    isBase,
    progress = { built: false },
  }: { replace: boolean; isBase: () => boolean; progress?: { built: boolean } },
): Promise<void> {
  const dir = path.join(basesRoot(context.home), key);
  const build = newBuild(context, key);
  let archive: string | undefined;
  let placed: boolean;
  try {
    const created = await createFromTemplate(context, build, template);
    const failure = created.failure ?? (await prepare(context, build, { kind: "pin", version: pin, telemetry })).failure;
    if (failure !== undefined) {
      throw new PlexusError(
        "create-failed",
        `Building the base for ${template.name} failed.\n${failure}`,
      );
    }
    progress.built = true;
    archive = "build" in created ? created.build : undefined;
    // What the build kept about itself is not the images' to copy.
    fs.rmSync(build.plexusDir, { recursive: true, force: true });
    renameImage(build.dir, build.diskName, baseFileName);
    fs.mkdirSync(basesRoot(context.home), { recursive: true });
    placed = await putInPlace(context.home, build.dir, dir, { replace, isBase });
  } catch (error) {
    await removeAfterFailure(context.home, build);
    throw error;
  }
  if (!placed) {
    // Another create put the same base in place meanwhile, and it is as good.
    return;
  }
  writeLine(buildRecord(context.home, key), archive);
  // Never fails: the base is in place, and an older failure record no longer
  // holds it back once the build record names a newer build.
  writeLine(rebuildFailureRecord(context.home, key), undefined);
}

/**
 * Renames a build in as the base at `dir`. Windows holds a directory for a
 * moment after the VM that built it ends, so the build is first renamed
 * beside the bases, trying again for a while, under a name the sweep of
 * leftovers finds. The base in place stays there meanwhile. To `replace` it,
 * it is then moved out, and put back when the build cannot take its place.
 * Answers false when another create put its base in place meanwhile: that
 * base is as good.
 */
async function putInPlace(
  home: string,
  build: string,
  dir: string,
  { replace, isBase }: { replace: boolean; isBase: () => boolean },
): Promise<boolean> {
  const staged = ownedName(path.join(path.dirname(dir), buildPrefix));
  await renameRetrying(build, staged);
  let placed = false;
  try {
    // Without `replace`, there was no base when the build began: any base in
    // place now is another create's.
    const before = replace ? directoryIdentity(dir) : undefined;
    const replaced = replace ? await moveOut(home, dir) : undefined;
    try {
      await renameRetrying(staged, dir);
      placed = true;
    } catch (error) {
      await putBack(replaced, dir);
      const after = directoryIdentity(dir);
      if (after !== undefined && after !== before && isBase()) {
        return false;
      }
      throw error;
    }
    if (replaced !== undefined) {
      // What stays is left for the sweep of leftovers: the new base is in place.
      await removeQuietly(replaced);
    }
    return true;
  } finally {
    if (!placed) {
      await removeQuietly(staged);
    }
  }
}

/** Puts back a base moved out, unless another took its place meanwhile. */
async function putBack(out: string | undefined, dir: string): Promise<void> {
  if (out === undefined) {
    return;
  }
  try {
    await renameRetrying(out, dir);
  } catch {
    await removeQuietly(out);
  }
}

/** Where a base records which build of its template's archive it was made from. */
function buildRecord(home: string, key: string): string {
  return path.join(basesRoot(home), `${key}${buildSuffix}`);
}

/** Where a rebuild that failed is recorded, with the build it was for. */
function rebuildFailureRecord(home: string, key: string): string {
  return path.join(basesRoot(home), `${key}${rebuildFailedSuffix}`);
}

/** The build a rebuild failed on, on the record's first line, and why, on its second. */
function readRebuildFailure(home: string, key: string): { archive: string; detail?: string } | undefined {
  try {
    const [archive, detail] = fs.readFileSync(rebuildFailureRecord(home, key), "utf8").split(/\r?\n/);
    return archive.trim() === "" ? undefined : { archive: archive.trim(), ...(detail?.trim() ? { detail: detail.trim() } : {}) };
  } catch {
    return undefined;
  }
}

function writeRebuildFailure(home: string, key: string, archive: string, detail: string): void {
  try {
    fs.writeFileSync(rebuildFailureRecord(home, key), `${archive}\n${detail}\n`, "utf8");
  } catch {
    // Not remembered: the next create tries again.
  }
}

/** A record's one line, or undefined. */
function readLine(file: string): string | undefined {
  try {
    const line = fs.readFileSync(file, "utf8").trim();
    return line === "" ? undefined : line;
  } catch {
    return undefined;
  }
}

/** Writes a record's one line, or removes the record when there is none to write. */
function writeLine(file: string, line: string | undefined): void {
  try {
    if (line === undefined) {
      fs.rmSync(file, { force: true });
    } else {
      fs.writeFileSync(file, `${line}\n`, "utf8");
    }
  } catch {
    // Unrecorded, the base is built again at the next create that follows its builds.
  }
}

/**
 * Says that a create is copying the base now. Written before the copy, so a
 * base being copied was used within the last day, which `evictBases` never
 * removes.
 */
function used(context: ImagesContext, key: string): void {
  try {
    fs.writeFileSync(path.join(basesRoot(context.home), `${key}${usedSuffix}`), `${context.now()}\n`, "utf8");
  } catch {
    // Unstamped, the base counts as used when its directory last changed.
  }
}

/** How long a base no create has used is kept. */
export const unusedBaseMs = 30 * 24 * 60 * 60_000;

/** How much the bases may hold before the least recently used go, oldest first. */
export const basesCapBytes = 5 * 1024 ** 3;

/** A base used this recently is never removed: a create may still be copying it. */
export const recentlyUsedBaseMs = 24 * 60 * 60_000;

/**
 * Removes the bases no create has used for `unusedMs`, and, while the bases
 * hold more than `capBytes`, the least recently used, but never one used
 * within `recentlyUsedBaseMs`. A pin plays no part: another PLexus sharing
 * the home may be creating from a base of its own pin. A failure record goes
 * once it no longer holds a base back, and a base's records with it.
 */
export async function evictBases(
  context: ImagesContext,
  limits: { unusedMs?: number; capBytes?: number } = {},
): Promise<void> {
  const unusedMs = limits.unusedMs ?? unusedBaseMs;
  const capBytes = limits.capBytes ?? basesCapBytes;
  const root = basesRoot(context.home);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  const now = context.now();
  const bases = entries
    // A name with the build prefix is a base being removed, which the sweep of leftovers finishes.
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith(buildPrefix) &&
        isFile(path.join(root, entry.name, `${baseFileName}.image`)),
    )
    .map((entry) => {
      const dir = path.join(root, entry.name);
      return { key: entry.name, dir, usedAt: lastUsed(root, entry.name), bytes: treeBytes(dir) };
    })
    .sort((left, right) => left.usedAt - right.usedAt);
  let held = bases.reduce((total, base) => total + base.bytes, 0);
  for (const base of bases) {
    if (now - base.usedAt < recentlyUsedBaseMs) {
      break;
    }
    if (now - base.usedAt >= unusedMs || held > capBytes) {
      // A create may have stamped it while an earlier removal waited. The
      // stamp is read again right before the rename, and the rename does not
      // wait: a base that is held is left for a later create to remove.
      if (now - lastUsed(root, base.key) < recentlyUsedBaseMs) {
        continue;
      }
      try {
        await removeDirectory(context.home, base.dir, { wait: false });
        for (const suffix of [usedSuffix, buildSuffix, rebuildFailedSuffix]) {
          fs.rmSync(path.join(root, `${base.key}${suffix}`), { force: true });
        }
        held -= base.bytes;
      } catch {
        // Left for a later create to remove.
      }
    }
  }
  for (const entry of entries) {
    // A record of a base a release that keeps none removed.
    const recordOf = [buildSuffix, rebuildFailedSuffix].find((suffix) => entry.name.endsWith(suffix));
    if (entry.isFile() && recordOf !== undefined && !fs.existsSync(path.join(root, entry.name.slice(0, -recordOf.length)))) {
      fs.rmSync(path.join(root, entry.name), { force: true });
    }
    if (entry.isFile() && entry.name.endsWith(failedSuffix)) {
      const failure = readFailure(path.join(root, entry.name));
      if (failure === undefined || now - failure.at >= failedTelemetryBaseRetryMs) {
        fs.rmSync(path.join(root, entry.name), { force: true });
      }
    }
  }
}

/** When a create last used the base: its stamp, else when its directory last changed. */
function lastUsed(root: string, key: string): number {
  try {
    const at = Number(fs.readFileSync(path.join(root, `${key}${usedSuffix}`), "utf8").trim());
    if (Number.isFinite(at)) {
      return at;
    }
  } catch {
    // No stamp: a base this release did not copy yet.
  }
  try {
    return fs.statSync(path.join(root, key)).mtimeMs;
  } catch {
    return 0;
  }
}

/** The bytes a directory's files hold, links not followed. */
function treeBytes(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += treeBytes(file);
    } else {
      try {
        total += fs.lstatSync(file).size;
      } catch {
        // Gone meanwhile.
      }
    }
  }
  return total;
}

/**
 * A copy of the base as the image `files` names, assembled outside the store
 * and renamed in, so that a half-copied image is never listed. `finish` adds
 * what the image keeps about itself before the rename.
 *
 * A rebuild may swap a new base in while the copy runs, which would leave the
 * image half of each: an image with changes it was not saved with. So when
 * the base in place is no longer the one the copy began from, the copy is
 * made again, from the new one.
 *
 * Between the old base and the new one there is none for a moment, longer
 * where Windows holds the new one (see `putInPlace`). A copy that finds none
 * waits for it: trying again at once would find none each time.
 */
export async function copyBase(
  context: ImagesContext,
  base: string,
  files: ImageFiles,
  finish: (assembled: ImageFiles) => void,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const began = await identityInPlace(context, base);
    const assembly = ownedName(path.join(tmpRoot(context.home), `${files.diskName}-`));
    try {
      let failure: unknown;
      try {
        copyTree(base, assembly);
      } catch (error) {
        failure = error;
      }
      const swapped = directoryIdentity(base) !== began;
      if (swapped && attempt < copyAttempts) {
        continue;
      }
      if (failure !== undefined) {
        throw failure;
      }
      if (swapped) {
        throw new PlexusError("create-failed", "The base was built again each time it was copied. Create the image again.");
      }
      const assembled = filesOfDirectory(assembly, files.name, files.diskName);
      renameImage(assembly, baseFileName, files.diskName);
      finish(assembled);
      await moveIntoStore(assembly, files);
      return;
    } finally {
      // What stays is left for the sweep of leftovers, which finds it by its name.
      await removeQuietly(assembly);
    }
  }
}

/** How many times a create copies a base that rebuilds keep swapping out as it copies. */
const copyAttempts = 3;

/**
 * How long a create waits for a base that a rebuild moved out: as long as
 * the rename of the new one is tried again, and then that of the old one back.
 */
const baseSwapMs = 30_000;

/** Which directory is the base at `dir`, once there is one. */
async function identityInPlace(context: ImagesContext, dir: string): Promise<string> {
  const deadline = context.now() + baseSwapMs;
  for (;;) {
    const identity = directoryIdentity(dir);
    if (identity !== undefined) {
      return identity;
    }
    if (context.now() >= deadline) {
      throw new PlexusError("create-failed", "The base this image is copied from is gone. Create the image again: that builds a new one.");
    }
    await context.sleep(context.pollMs);
  }
}

/** Which directory is at `dir`: a rename keeps it, a directory renamed in its place is another. Nothing when there is none. */
function directoryIdentity(dir: string): string | undefined {
  try {
    const { dev, ino } = fs.statSync(dir, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}

/**
 * Rename a directory in as the image `files` names, whole: a name another
 * create took meanwhile is refused, and that create's image left alone. On
 * Windows the directory may still be held by the VM that just ran in it, or
 * by a program reading the files just written, so the rename tries again for
 * a while.
 */
export async function moveIntoStore(dir: string, files: ImageFiles): Promise<void> {
  fs.mkdirSync(path.dirname(files.dir), { recursive: true });
  try {
    await renameRetrying(dir, files.dir);
  } catch (error) {
    if (fs.existsSync(files.dir)) {
      throw new PlexusError("image-exists", texts.imageExists(files.name));
    }
    throw error;
  }
}

// Clone where the filesystem can: an image is hundreds of megabytes that the
// copy then rewrites a little of at a time. `skip` leaves out entries of the
// top directory by name.
function copyTree(source: string, target: string, skip: (name: string) => boolean = () => false): void {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (skip(entry.name)) {
      continue;
    }
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      copyTree(from, to);
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(from), to);
    } else {
      fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
    }
  }
}

/** Rename the image a directory holds: its image and changes files. */
export function renameImage(dir: string, from: string, to: string): void {
  for (const extension of [".image", ".changes"]) {
    const source = path.join(dir, `${from}${extension}`);
    if (fs.existsSync(source)) {
      fs.renameSync(source, path.join(dir, `${to}${extension}`));
    }
  }
}
