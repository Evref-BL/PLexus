/**
 * A claim is a file naming the process that holds it and since when: a
 * start's launch lock, a create's building marker. A claim whose process is
 * gone, or that has been held longer than its work can take, is stale, so a
 * process that was killed never blocks an image for good.
 */
import fs from "node:fs";
import { longCommandTimeoutMs } from "../launcher/port.js";
import type { ImagesContext } from "./context.js";
import { errorCode, isPidAlive, type ImageFiles } from "./store.js";

export interface ClaimHolder {
  pid: number;
  at: string;
}

// A held claim names no holder while its creator has not written it yet.
export type ClaimState =
  | { state: "free" }
  | { state: "held"; holder?: ClaimHolder }
  | { state: "stale"; content: string };

// An exclusive create makes the file empty, and the claim is written into it
// right after: a claim that cannot be read yet is its creator's this long.
const writingMs = 10_000;

/** What this process writes to hold a claim. */
export function claimContent(context: ImagesContext): string {
  return JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString() });
}

export function readClaim(context: ImagesContext, file: string, maxAgeMs: number): ClaimState {
  let content: string;
  let writtenAt: number;
  let descriptor: number;
  try {
    descriptor = fs.openSync(file, "r");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { state: "free" };
    }
    throw error;
  }
  try {
    content = fs.readFileSync(descriptor, "utf8");
    writtenAt = fs.fstatSync(descriptor).mtimeMs;
  } finally {
    fs.closeSync(descriptor);
  }

  const holder = parseHolder(content);
  if (holder === undefined) {
    return context.now() - writtenAt < writingMs ? { state: "held" } : { state: "stale", content };
  }
  const age = context.now() - Date.parse(holder.at);
  return isPidAlive(holder.pid) && age < maxAgeMs
    ? { state: "held", holder }
    : { state: "stale", content };
}

/**
 * Hold the claim `file` names, taking it over from a holder that is gone.
 * Answers how to release it, or who holds it instead.
 */
export function takeClaim(
  context: ImagesContext,
  file: string,
  maxAgeMs: number,
): { release: () => void } | { heldBy?: ClaimHolder } {
  const content = claimContent(context);
  // Each round either creates the claim, finds it held, or removes a stale
  // one; losing every round to other processes is losing to a live holder.
  for (let round = 0; round < 3; round += 1) {
    try {
      fs.writeFileSync(file, content, { flag: "wx" });
      return { release: () => releaseClaim(file, content) };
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
      removeStaleClaim(context, file, found.content);
    }
  }
  return {};
}

/** Remove the claim this process made, unless it is another's now. */
function releaseClaim(file: string, content: string): void {
  if (claimText(file) === content) {
    fs.rmSync(file, { force: true });
  }
}

/**
 * Remove a stale claim if it still says `content`. Several processes can
 * find the same stale claim, and once the first removed it another may have
 * made its own, which a second remover must not take away. So removers take
 * turns, each holding `<file>.removing` while it reads the claim again and
 * removes it; a process that finds another's turn leaves the claim to it.
 */
export function removeStaleClaim(context: ImagesContext, file: string, content: string): void {
  const turn = `${file}${removingSuffix}`;
  try {
    fs.writeFileSync(turn, claimContent(context), { flag: "wx" });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw error;
    }
    // A remover that died during its turn would hold every other off.
    const found = readClaim(context, turn, writingMs);
    if (found.state === "stale" && claimText(turn) === found.content) {
      fs.rmSync(turn, { force: true });
    }
    return;
  }
  try {
    if (claimText(file) === content) {
      fs.rmSync(file, { force: true });
    }
  } finally {
    fs.rmSync(turn, { force: true });
  }
}

/** Beside a claim while a process removes it. */
const removingSuffix = ".removing";

/** What the claim says, or nothing when there is none. */
function claimText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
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
