/**
 * The processes of an image that failed and were ended while the image went
 * on. The image writes them in `process-failures.json`, as `outliveErrors` of
 * its start script says. The first to ask for them takes them, so that each
 * is told once, by whichever server or command makes the next call.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import type { ImagesContext } from "./context.js";
import { readPart } from "./logs.js";
import { imageFiles } from "./store.js";

/** An error that ended a process of an image. */
export interface ProcessFailure {
  /** The error's description, on one line. */
  error: string;
  /** The name of the process it ended. */
  process: string;
  priority: number;
  /** The first frames of the stack, the innermost first. */
  frames: string[];
  /** How many times the same error did so since failures were last told. */
  times: number;
}

export interface ProcessFailures {
  failures: ProcessFailure[];
  /** How many more failed, on other errors. */
  others: number;
}

/** More than the image writes. */
const readBytes = 1024 * 1024;

/** Takes what the image wrote of its failed processes; nothing when none failed since they were last taken. */
export function takeProcessFailures(context: ImagesContext, name: string): ProcessFailures | undefined {
  const { processFailures } = imageFiles(context, name);
  const taken = `${processFailures}.${crypto.randomUUID()}`;
  try {
    fs.renameSync(processFailures, taken);
  } catch {
    // None failed, or another took them, or the image writes them now: the next call then tells them.
    return undefined;
  }
  const { text } = readPart(taken, readBytes);
  fs.rmSync(taken, { force: true });
  try {
    return failuresIn(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function failuresIn(read: { failures?: unknown; others?: unknown } | null): ProcessFailures | undefined {
  const failures = (Array.isArray(read?.failures) ? read.failures : []).filter(
    (each): each is ProcessFailure =>
      typeof each?.error === "string" &&
      typeof each.process === "string" &&
      typeof each.priority === "number" &&
      typeof each.times === "number" &&
      Array.isArray(each.frames),
  );
  return failures.length === 0 ? undefined : { failures, others: typeof read?.others === "number" ? read.others : 0 };
}

/** A process given no name prints a number, which says nothing. */
function processNamed(name: string): string {
  return /^\d*$/.test(name) ? "an unnamed process" : `process ${name}`;
}

/** What an answer says of them. */
export function processFailuresText(name: string, { failures, others }: ProcessFailures): string {
  return [
    `An error no handler took ended a process of image ${name}, and not the image:`,
    ...failures.flatMap(({ error, process, priority, times, frames }) => [
      `${error}, in ${processNamed(process.trim())}, priority ${priority}${times === 1 ? "" : `, ${times} times`}`,
      ...frames.map((frame) => `  ${frame}`),
    ]),
    ...(others === 0 ? [] : [`${others} more on other errors, some of them in the image's PharoDebug.log.`]),
  ].join("\n");
}
