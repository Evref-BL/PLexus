/**
 * A claim is a file naming the process that holds it and since when: a
 * start's launch lock, a create's building marker. A claim whose process is
 * gone, or that has been held longer than its work can take, is stale, so a
 * process that was killed never blocks an image for good.
 */
import fs from "node:fs";
import { longCommandTimeoutMs } from "../launcher/port.js";
import type { ImagesContext } from "./context.js";
import { errorCode, isPidAlive, ownedName, type ImageFiles } from "./store.js";

export interface ClaimHolder {
  pid: number;
  at: string;
}

// A held claim names no holder while its creator has not written it yet. A
// stale one is known by its identity, so that only that file is removed.
export type ClaimState =
  | { state: "free" }
  | { state: "held"; holder?: ClaimHolder }
  | { state: "stale"; identity: string };

// An exclusive create makes the file empty, and the claim is written into it
// right after: a claim that cannot be read yet is its creator's this long.
const writingMs = 10_000;

/** How often a release looks again whether another process's turn is over. */
const turnPollMs = 10;

/** What this process writes to hold a claim. */
export function claimContent(context: ImagesContext): string {
  return JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString() });
}

export function readClaim(context: ImagesContext, file: string, maxAgeMs: number): ClaimState {
  const found = claimFile(file);
  if (found === undefined) {
    return { state: "free" };
  }
  const { content, writtenAt, identity } = found;
  const holder = parseHolder(content);
  if (holder === undefined) {
    return context.now() - writtenAt < writingMs ? { state: "held" } : { state: "stale", identity };
  }
  const age = context.now() - Date.parse(holder.at);
  return isPidAlive(holder.pid) && age < maxAgeMs
    ? { state: "held", holder }
    : { state: "stale", identity };
}

/**
 * Hold the claim `file` names, taking it over from a holder that is gone.
 * Answers how to release it and whether it is still held, which a holder that
 * took longer than others wait must ask, or who holds it instead.
 */
export function takeClaim(
  context: ImagesContext,
  file: string,
  maxAgeMs: number,
): { release: () => Promise<void>; held: () => boolean } | { heldBy?: ClaimHolder } {
  const content = claimContent(context);
  // Each round either creates the claim, finds it held, or removes a stale
  // one; losing every round to other processes is losing to a live holder.
  for (let round = 0; round < 3; round += 1) {
    try {
      fs.writeFileSync(file, content, { flag: "wx" });
      const made = claimFile(file)?.identity;
      return {
        release: () => releaseClaim(context, file, made),
        held: () => made !== undefined && claimFile(file)?.identity === made,
      };
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw error;
      }
    }
    const found = readClaim(context, file, maxAgeMs);
    if (found.state === "held") {
      return found.holder === undefined ? {} : { heldBy: found.holder };
    }
    if (found.state === "stale") {
      removeStaleClaim(context, file, found.identity);
    }
  }
  return {};
}

/**
 * Remove the claim this process made, unless another's is there now. A
 * remover may find it stale, since a taker that waits less holds it for
 * less, so a release takes its turn as removers do, once another's is over.
 */
async function releaseClaim(context: ImagesContext, file: string, made: string | undefined): Promise<void> {
  if (made === undefined) {
    return;
  }
  for (;;) {
    const endTurn = takeTurn(context, file);
    if (endTurn !== undefined) {
      try {
        removeIfSame(file, made);
      } finally {
        endTurn();
      }
      return;
    }
    await context.sleep(turnPollMs);
  }
}

/**
 * Remove a stale claim if it is still the file found stale. Several processes
 * can find the same stale claim, and once the first removed it another may
 * have made its own, which a second remover must not take away. So removers,
 * and releases, take turns, each holding `<file>.removing` while it looks at
 * the claim again and removes it; a remover that finds another's turn leaves
 * the claim to it.
 */
export function removeStaleClaim(context: ImagesContext, file: string, identity: string): void {
  const endTurn = takeTurn(context, file);
  if (endTurn === undefined) {
    return;
  }
  try {
    removeIfSame(file, identity);
  } finally {
    endTurn();
  }
}

/**
 * Take the turn to remove the claim `file` names, and answer how to end it;
 * nothing while another process has it. The turn of a process that died in
 * it, which would hold every other off, is removed.
 */
function takeTurn(context: ImagesContext, file: string): (() => void) | undefined {
  const turn = `${file}${removingSuffix}`;
  try {
    fs.writeFileSync(turn, claimContent(context), { flag: "wx" });
    const mine = claimFile(turn)?.identity;
    return () => {
      if (mine !== undefined) {
        removeIfSame(turn, mine);
      }
    };
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw error;
    }
  }
  const found = readClaim(context, turn, writingMs);
  if (found.state === "stale") {
    removeIfSame(turn, found.identity);
  }
  return undefined;
}

/** Beside a claim while a process removes it. */
const removingSuffix = ".removing";

/**
 * Remove the file if it is still the one `identity` names. It is moved aside
 * first: on a Windows volume without POSIX deletes, a file removed while
 * another process has it open keeps its name until it is closed, and making
 * a new claim of that name fails meanwhile.
 */
function removeIfSame(file: string, identity: string): void {
  if (claimFile(file)?.identity !== identity) {
    return;
  }
  const aside = ownedName(`${file}-`);
  try {
    fs.renameSync(file, aside);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  fs.rmSync(aside, { force: true });
}

/**
 * What a claim file says, when it was last written, and its identity: its
 * device and inode, when it was last written and what it says. A file made
 * after another was removed may get its inode, but not also its time and
 * what it says.
 */
function claimFile(file: string): { content: string; writtenAt: number; identity: string } | undefined {
  let descriptor: number;
  try {
    descriptor = fs.openSync(file, "r");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  try {
    const content = fs.readFileSync(descriptor, "utf8");
    const stats = fs.fstatSync(descriptor, { bigint: true });
    return {
      content,
      writtenAt: Number(stats.mtimeMs),
      identity: `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${content}`,
    };
  } finally {
    fs.closeSync(descriptor);
  }
}

function parseHolder(content: string): ClaimHolder | undefined {
  try {
    const parsed = JSON.parse(content) as Partial<ClaimHolder>;
    return Number.isInteger(parsed.pid) && typeof parsed.at === "string"
      ? { pid: parsed.pid as number, at: parsed.at }
      : undefined;
  } catch {
    return undefined;
  }
}

// A create runs at most two long steps, one making the image from
// its template and one preparing it. A building marker older than that
// outlived its create, whatever process its pid names by now.
const createMaxMs = 2 * longCommandTimeoutMs + 10 * 60_000;

/** Whether a create is making this image now, or made it and ended first. */
export function buildingState(context: ImagesContext, files: ImageFiles): ClaimState {
  return readClaim(context, files.building, createMaxMs);
}
