/**
 * The processes of an image that failed and were ended while the image went
 * on. The image writes them in `process-failures.json`, as `outliveErrors` of
 * its start script says. The first to ask for them takes them, so that each
 * is told once: by whichever server or command makes the next call, or stops
 * the image or starts it again before one is made.
 */
import fs from "node:fs";
import { takeClaim } from "./claims.js";
import type { ImagesContext } from "./context.js";
import { readPart } from "./logs.js";
import { imageFiles, ownedName, type ImageFiles } from "./store.js";

/** An error that ended a process of an image. */
export interface ProcessFailure {
  /** The error's description, on one line. */
  error: string;
  /** The name of the process it ended. */
  process: string;
  priority: number;
  /** The first frames of the stack, the innermost first. */
  frames: string[];
  /** How many times the same error did so since failures were last told. The process and the frames are the last ones. */
  times: number;
}

export interface ProcessFailures {
  failures: ProcessFailure[];
  /** How many more failed, on other errors. */
  others: number;
}

/** More than the image writes. */
const readBytes = 1024 * 1024;

/** How long a claim on what was told may last. It takes a few milliseconds. */
const claimMs = 10_000;

/** What the image wrote: what failed in this run of it, counted, each failure with its `id`. */
interface Written extends ProcessFailures {
  run: string;
  failures: Array<ProcessFailure & { id: string }>;
}

/** What answers told of a run: how many times each failure happened, by its `id`, and how many others there were. */
interface Told {
  run: string;
  times: Record<string, number>;
  others: number;
}

/**
 * Takes the failed processes of the image that no answer told yet; nothing
 * when there are none. It writes that they are told first. One that it cannot
 * take now, as when the image writes them or another process takes them, is
 * left to the next call.
 */
export function takeProcessFailures(context: ImagesContext, name: string): ProcessFailures | undefined {
  const files = imageFiles(context, name);
  // Most calls find nothing new, and need no claim to see it.
  if (untoldIn(files) === undefined) {
    return undefined;
  }
  try {
    const claim = takeClaim(context, `${files.processFailuresTold}.lock`, claimMs);
    if (!("release" in claim)) {
      return undefined;
    }
    try {
      return takeUntold(files);
    } finally {
      claim.release().catch(() => undefined);
    }
  } catch {
    return undefined;
  }
}

function takeUntold(files: ImageFiles): ProcessFailures | undefined {
  const found = untoldIn(files);
  if (found === undefined) {
    return undefined;
  }
  const { untold, now } = found;
  const draft = ownedName(`${files.processFailuresTold}-`);
  try {
    fs.writeFileSync(draft, JSON.stringify(now), "utf8");
    fs.renameSync(draft, files.processFailuresTold);
  } catch (error) {
    fs.rmSync(draft, { force: true });
    throw error;
  }
  return untold;
}

/** What no answer told yet, and what is told once one does. */
function untoldIn(files: ImageFiles): { untold: ProcessFailures; now: Told } | undefined {
  const written = writtenIn(readJson(files.processFailures));
  if (written === undefined) {
    return undefined;
  }
  const read = readJson(files.processFailuresTold) as Told | undefined;
  if (read === undefined && fs.existsSync(files.processFailuresTold)) {
    // Another program holds it: what was told is not known now.
    return undefined;
  }
  const told: Told = read?.run === written.run ? read : { run: written.run, times: {}, others: 0 };
  const failures = written.failures.flatMap(({ id, ...failure }) => {
    const times = failure.times - (told.times[id] ?? 0);
    return times > 0 ? [{ ...failure, times }] : [];
  });
  const others = written.others - told.others;
  if (failures.length === 0 && others === 0) {
    return undefined;
  }
  const now: Told = {
    run: written.run,
    times: Object.fromEntries(written.failures.map(({ id, times }) => [id, times])),
    others: written.others,
  };
  return { untold: { failures, others }, now };
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readPart(file, readBytes).text);
  } catch {
    return undefined;
  }
}

function writtenIn(read: unknown): Written | undefined {
  const { run, failures, others } = (read ?? {}) as Partial<Written>;
  return typeof run === "string" &&
    typeof others === "number" &&
    Array.isArray(failures) &&
    failures.every(
      (each) =>
        typeof each?.id === "string" &&
        typeof each.error === "string" &&
        typeof each.process === "string" &&
        typeof each.priority === "number" &&
        typeof each.times === "number" &&
        Array.isArray(each.frames),
    )
    ? { run, failures, others }
    : undefined;
}

/** A process given no name prints a number, which says nothing. */
function processNamed(name: string): string {
  return /^\d*$/.test(name) ? "an unnamed process" : `process ${name}`;
}

/** What an answer says of them; `earlier` when the image has been started again since. */
export function processFailuresText(name: string, { failures, others }: ProcessFailures, earlier = false): string {
  return [
    `${earlier ? "In its last run, an" : "An"} error no handler took ended a process of image ${name}, and not the image:`,
    ...failures.flatMap(({ error, process, priority, times, frames }) => [
      `${error}, in ${processNamed(process.trim())}, priority ${priority}${times === 1 ? "" : `, ${times} times`}`,
      ...frames.map((frame) => `  ${frame}`),
    ]),
    ...(others === 0 ? [] : [`${others} more on other errors, some of them in the image's PharoDebug.log.`]),
  ].join("\n");
}
