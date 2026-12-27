/**
 * Why an image stopped while a call ran or as it started, from what its VM and
 * Pharo wrote since then, and from how the VM ended. It reads files and writes
 * nothing.
 */
import { setTimeout as delay } from "node:timers/promises";
import { launchLogsOf, vmEndIn, type VmEnd } from "../launcher/launchLogs.js";
import { homeProfile } from "../launcher/profile.js";
import type { ImagesContext } from "./context.js";
import { crashFileSize, crashReportSince, type CrashReport } from "./crashReport.js";
import { loggedError, readPart, type LoggedError } from "./logs.js";
import { existingImage } from "./store.js";

/** The moment a call is sent to an image: what the image writes from then on, the call may have made it write. */
export interface CallSent {
  /** In milliseconds. The debug log dates its entries by this machine's clock. */
  time: number;
  /** How many bytes the image's crash file held. */
  crashFileSize: number;
}

/** What is known of the end of an image that stopped: each part only when it is. */
export interface ImageEnd {
  /** The error it quit on, which no handler took. */
  error?: LoggedError;
  /** What its VM wrote in its crash file. */
  crash?: CrashReport;
  /** An error the VM found itself, and ended on. */
  vmError?: string;
  /** How its VM ended. Only the process that started a VM is told, so it is not known when that one is gone. */
  vm?: Omit<VmEnd, "time">;
}

/**
 * The crash the VM ended on, and what it reported of it. A report of an
 * exception the VM may have outlived is none.
 */
export function crashEndedOn({ crash, vm }: ImageEnd): { cause: NonNullable<CrashReport["cause"]>; file: string } | undefined {
  const cause = crash?.cause;
  return crash !== undefined && cause !== undefined && (cause.exceptionCode === undefined || cause.exceptionCode === vm?.exitCode)
    ? { cause, file: crash.file }
    : undefined;
}

/**
 * How long an end waits to be recorded. The process that started the VM is
 * told at once, but may be another one, or busy.
 */
const endRecordedMs = 500;
const pollMs = 50;
/** How much of a start's error output is read, at each of its ends. */
const outputBytes = 64 * 1024;

/** The moment a call is sent to the image named. */
export function callSent(context: ImagesContext, name: string): CallSent {
  const time = Date.now();
  try {
    return { time, crashFileSize: crashFileSize(existingImage(context, name).dir) };
  } catch {
    return { time, crashFileSize: 0 };
  }
}

/** What is known of the end of an image that no longer runs, and did when the call was sent. */
export async function imageEnd(context: ImagesContext, name: string, sent: CallSent): Promise<ImageEnd> {
  const files = existingImage(context, name);
  // The start whose VM the call went to.
  const stderrPath = launchLogsOf(homeProfile(context.home).logsDir, files.diskName)
    .filter((start) => Date.parse(start.started) <= sent.time)
    .at(-1)?.stderrPath;
  return endSince(context, name, stderrPath, sent);
}

/** What is known of the end of the VM that wrote this error output, from what was written since a moment it ran. */
export async function endSince(
  context: ImagesContext,
  name: string,
  stderrPath: string | undefined,
  sent: CallSent,
): Promise<ImageEnd> {
  const crash = crashReportSince(existingImage(context, name).dir, sent.crashFileSize);
  const error = loggedError(context, name, sent.time);
  const vm = await recordedEnd(stderrPath, sent.time);
  const vmError = vmErrorIn(readPart(stderrPath, outputBytes, "start").text, sent.time);
  return {
    ...(error === undefined ? {} : { error }),
    ...(crash === undefined ? {} : { crash }),
    ...(vmError === undefined ? {} : { vmError }),
    ...(vm === undefined ? {} : { vm }),
  };
}

async function recordedEnd(stderrPath: string | undefined, from: number): Promise<ImageEnd["vm"]> {
  if (stderrPath === undefined) {
    return undefined;
  }
  for (const until = Date.now() + endRecordedMs; ; await delay(pollMs)) {
    const end = vmEndIn(readPart(stderrPath, 4096).text);
    if (end !== undefined && end.time >= from) {
      const { time: _, ...how } = end;
      return how;
    }
    if (Date.now() >= until) {
      return undefined;
    }
  }
}

// [ERROR] 2026-12-24 09:44:09.000 error (src/debug.c:45):the message
const vmErrorLine = /^\[ERROR\] (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?) error \([^)]*debug\.c:\d+\): ?(.+)$/gm;

/** The error a VM printed as it ended on it, dated to the second, in this machine's local time. */
function vmErrorIn(stderr: string, from: number): string | undefined {
  for (const [, day, time, message] of stderr.matchAll(vmErrorLine)) {
    if (Date.parse(`${day}T${time}`) >= Math.floor(from / 1000) * 1000) {
      const line = message.replace(/\s+/g, " ").trim();
      return line.length <= 300 ? line : `${line.slice(0, 299)}…`;
    }
  }
  return undefined;
}
