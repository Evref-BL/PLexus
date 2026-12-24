/**
 * What an image logged in a time range: the entries of the debug log Pharo
 * writes beside the image, and what the VM of each start printed, which a
 * start keeps in the profile's logs. It reads files and writes nothing.
 */
import fs from "node:fs";
import path from "node:path";
import { PlexusError } from "../errors.js";
import { launchLogsOf } from "../launcher/launchLogs.js";
import { homeProfile } from "../launcher/profile.js";
import type { DebugLogEntry, ImageLogs, LogsOptions, StartOutput } from "../types.js";
import type { ImagesContext } from "./context.js";
import { imagesInScope } from "./list.js";
import { existingImage, type ImageFiles } from "./store.js";

/** How many entries of the range an image's answer holds: the last ones. */
export const entriesKept = 10;
/** How much of an entry is kept: its head, where the error and the first frames are. */
const entryChars = 3000;
/** How much of a start's output is kept: its end, where a failure is. */
const outputChars = 2000;
/**
 * How much of the end of a debug log is read. A log grows without bound,
 * past what a string can hold; its last entries are at its end.
 */
export const debugLogBytes = 16 * 1024 * 1024;

/** The images in scope, or the one named, with what each logged from `from` to `to`. */
export async function logs(context: ImagesContext, name?: string, options: LogsOptions = {}): Promise<ImageLogs[]> {
  const [from, to] = [instant(options.from, "from"), instant(options.to, "to")];
  if (from > to) {
    throw new PlexusError("invalid-arguments", `to is to come after from: ${String(options.to)} is before ${String(options.from)}.`);
  }
  const images = name === undefined ? imagesInScope(context) : [existingImage(context, name)];
  const logsDir = homeProfile(context.home).logsDir;
  return images.map((files) => logsOf(files, logsDir, from, to));
}

// An ISO date, and time with seconds and an offset if any: 2026-11-03,
// 2026-11-03T14:05, 2026-11-03T14:05:00.5+01:00.
const isoTime = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?))?$/i;

/** Whether a year, month and day name a day of the calendar: not 30 February. */
function isDay(year: number, month: number, day: number): boolean {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * A range's end in milliseconds. A day alone is this machine's day, as the
 * debug log's dates are: `from` its start, `to` its end.
 */
function instant(given: string | Date | undefined, option: string): number {
  if (given === undefined) {
    return option === "from" ? -Infinity : Infinity;
  }
  let time = NaN;
  if (given instanceof Date) {
    time = given.getTime();
  } else {
    const text = String(given).trim();
    const iso = isoTime.exec(text);
    if (iso !== null && isDay(Number(iso[1]), Number(iso[2]), Number(iso[3]))) {
      if (iso[4] === undefined) {
        const end = option === "to" ? 1 : 0;
        const day = new Date(0);
        day.setFullYear(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]) + end);
        day.setHours(0, 0, 0, 0);
        time = day.getTime() - end;
      } else {
        time = Date.parse(`${text.slice(0, 10)}T${iso[4]}`);
      }
    }
  }
  if (Number.isNaN(time)) {
    throw new PlexusError("invalid-arguments", `${option} is a date and time such as 2026-11-03T14:05:00Z, not ${String(given)}.`);
  }
  return time;
}

function logsOf(files: ImageFiles, logsDir: string, from: number, to: number): ImageLogs {
  const read = readPart(path.join(files.dir, "PharoDebug.log"), debugLogBytes);
  const entries = debugLogEntries(read.text);
  const dated = entries.filter((entry) => entry.time >= from && entry.time <= to);
  const kept = dated.slice(-entriesKept);
  const starts = launchLogsOf(logsDir, files.diskName)
    .filter((start) => Date.parse(start.started) <= to && lastWritten(start) >= from)
    .map((start): StartOutput => {
      const stdout = tail(readPart(start.stdoutPath, outputChars * 4));
      const stderr = tail(readPart(start.stderrPath, outputChars * 4));
      return { started: start.started, ...(stdout ? { stdout } : {}), ...(stderr ? { stderr } : {}) };
    });
  // A log cut says from when it was read: its first entry, or when it was
  // last written if no entry was whole.
  const readFrom = entries.length > 0 ? entries[0].time : read.modified;
  return {
    name: files.name,
    debugLog: kept.map((entry): DebugLogEntry => ({ time: new Date(entry.time).toISOString(), text: head(entry.text) })),
    ...(dated.length > kept.length ? { earlierEntries: dated.length - kept.length } : {}),
    ...(read.cut && readFrom !== undefined ? { debugLogFrom: new Date(readFrom).toISOString() } : {}),
    starts,
  };
}

const months = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
// How Pharo dates an entry, in this machine's local time: 3 November 2026
// 3:02:01.25 pm, or 3:02 pm at an exact minute.
const dateLine = new RegExp(String.raw`^(\d{1,2}) (${months.join("|")}) (\d{4}) (\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)? ([ap]m)$`);

/** An error an image logged, as `loggedError` reads it. */
export interface LoggedError {
  /** When it was logged, in milliseconds. */
  time: number;
  /** Its message on one line, cut to its head. */
  error: string;
  /** The first frames of its stack, the innermost first. */
  frames: string[];
  /** Whether the stack has frames past those, or ones that could not be read. */
  more: boolean;
}

/** How much of an error's message `loggedError` keeps. */
const errorChars = 300;
/** How many of a stack's frames `loggedError` keeps: the innermost, where the error was signalled. */
export const framesKept = 10;

/**
 * The error the image quit on, when the last entry it logged from `from` on
 * is the one Pharo writes as it quits on an error no handler takes: the
 * entry, then the stacks of all its processes. An image run headless quits so;
 * one with a window logs such an error too, without the processes, and opens
 * a debugger instead. Nothing for any other entry, or none. It reads the
 * debug log, and writes nothing.
 */
export function loggedError(context: ImagesContext, name: string, from: number): LoggedError | undefined {
  const files = existingImage(context, name);
  const entry = debugLogEntries(readPart(path.join(files.dir, "PharoDebug.log"), debugLogBytes).text)
    .filter((each) => each.time >= from)
    .at(-1);
  if (entry === undefined || !entry.quit) {
    return undefined;
  }
  const error = entry.error.replace(/\s+/g, " ").trim();
  return {
    time: entry.time,
    error: error.length <= errorChars ? error : `${error.slice(0, errorChars - 1)}…`,
    frames: entry.frames.slice(0, framesKept),
    more: entry.frames.length > framesKept || !entry.wholeStack,
  };
}

/**
 * The last line of a block's frame: the end of its source, then the method
 * it is in, and the selector that method was sent when it is
 * `doesNotUnderstand:`.
 */
const blockFrameEnd = / in \S.*>>\S+( \S+)?$/;

/**
 * The frames of an entry's stack as Pharo prints it below its detailed frames:
 * one a line from `--- The full stack ---`, two lines of dashes marking the
 * fortieth, to a line that starts with dashes, which ends it, or a blank line
 * between frames. Before Pharo 14, a block's frame is its source, which may
 * run over several lines, blank ones among them, then ` in ` and its method:
 * such a frame is read as Pharo 14 prints it, `[ ] in` and the method. A
 * block whose end is not found leaves the stack read in part.
 */
function fullStack(lines: readonly string[]): { frames: string[]; whole: boolean } {
  const start = lines.indexOf("--- The full stack ---");
  if (start < 0) {
    return { frames: [], whole: false };
  }
  const frames: string[] = [];
  let block = false;
  for (const line of lines.slice(start + 1)) {
    if (block && line.startsWith("--")) {
      break;
    }
    if (block) {
      if (blockFrameEnd.test(line)) {
        frames.push(`[ ] in ${line.slice(line.lastIndexOf(" in ") + 4)}`);
        block = false;
      }
      continue;
    }
    if (line.trim() === "" || line.startsWith("--")) {
      break;
    }
    if (/^[\s-]+$/.test(line)) {
      continue;
    }
    if (line.startsWith("[") && !blockFrameEnd.test(line)) {
      block = true;
      continue;
    }
    frames.push(line.trim());
  }
  return { frames, whole: !block };
}

/**
 * A debug log's entry: when, its text, its error, the frames of its stack and
 * whether they are all of them, and whether the image quit on it.
 */
interface DebugLogEntryRead {
  time: number;
  text: string;
  error: string;
  frames: string[];
  wholeStack: boolean;
  quit: boolean;
}

/**
 * The dated entries of a debug log, each from the error it starts with to
 * the next entry or notice, with its error, the frames of its stack, and
 * whether the stacks of all the image's processes follow it, as when Pharo
 * quits on it. Pharo starts each with a line of its own, then the error,
 * whose message may run over several lines, then the date, a blank line and
 * the VM's line. An entry whose date cannot be read is left out, as is the
 * text before the first entry, which may be the end of one cut off.
 */
export function debugLogEntries(text: string): DebugLogEntryRead[] {
  const entries: DebugLogEntryRead[] = [];
  for (const part of text.split(/^THERE_BE_DRAGONS_HERE\r?$/m).slice(1)) {
    const lines = part.replace(/^\r?\n/, "").split(/\r?\n/);
    const dates = lines.map((line, index) => (index === 0 ? null : dateLine.exec(line.trim())));
    // The date Pharo wrote, above a blank line and the VM's; else, in a log
    // laid out otherwise, the first line that reads as a date.
    let at = dates.findIndex((date, index) => date !== null && lines[index + 1]?.trim() === "" && lines[index + 2]?.startsWith("VM: "));
    if (at < 0) {
      at = dates.findIndex((date) => date !== null);
    }
    if (at < 0) {
      continue;
    }
    // A notice comes after the stack, never in the error's message.
    const notice = lines.findIndex((line, index) => index > at && /^={10,}$/.test(line));
    const own = notice < 0 ? lines : lines.slice(0, notice);
    const [, day, month, year, hour, minute, second, fraction, half] = dates[at]!;
    let time = new Date(
      Number(year),
      months.indexOf(month),
      Number(day),
      (Number(hour) % 12) + (half === "pm" ? 12 : 0),
      Number(minute),
      Number(second ?? 0),
      Math.floor(Number(`0.${fraction ?? "0"}`) * 1000),
    ).getTime();
    // When clocks go back, an hour's times come twice, and are read as the
    // first. Entries only go forward: one before the entry above it is the
    // second.
    const before = entries.at(-1)?.time;
    if (before !== undefined && time < before && sameClock(time, time + hour1)) {
      time += hour1;
    }
    const stack = fullStack(own);
    entries.push({
      time,
      text: own.join("\n").trimEnd(),
      error: lines.slice(0, at).join("\n"),
      frames: stack.frames,
      wholeStack: stack.whole,
      quit: own.some((line, index) => index > at && line.startsWith("Processes and their stacks:")),
    });
  }
  return entries;
}

const hour1 = 3_600_000;

/** Whether two instants read the same on this machine's clock. */
function sameClock(a: number, b: number): boolean {
  const [x, y] = [new Date(a), new Date(b)];
  return x.getHours() === y.getHours() && x.getMinutes() === y.getMinutes() && x.getDate() === y.getDate();
}

function head(text: string): string {
  if (text.length <= entryChars) {
    return text;
  }
  return `${text.slice(0, entryChars).replace(/\n[^\n]*$/, "")}\n[the rest of this entry is cut]`;
}

function tail(read: { text: string; cut: boolean }): string {
  const trimmed = read.text.trimEnd();
  if (trimmed.length <= outputChars && !read.cut) {
    return trimmed;
  }
  const end = trimmed.length <= outputChars ? trimmed : trimmed.slice(-outputChars);
  return `[what came before is cut]\n${end.replace(/^[^\n]*\n/, "")}`;
}

/**
 * The last `bytes` of a regular file, or its first ones, or all of a smaller
 * one, whether it was cut, and when it was last written; nothing when it
 * cannot be read.
 */
export function readPart(file: string | undefined, bytes: number, part: "end" | "start" = "end"): { text: string; cut: boolean; modified?: number } {
  const none = { text: "", cut: false };
  if (file === undefined) {
    return none;
  }
  let fd: number | undefined;
  try {
    // Opening a pipe would wait for a writer.
    if (!fs.statSync(file).isFile()) {
      return none;
    }
    fd = fs.openSync(file, "r");
    const stat = fs.fstatSync(fd);
    const length = Math.min(stat.size, bytes);
    const buffer = Buffer.alloc(length);
    const got = fs.readSync(fd, buffer, 0, length, part === "end" ? stat.size - length : 0);
    return { text: buffer.subarray(0, got).toString("utf8"), cut: stat.size > length, modified: stat.mtimeMs };
  } catch {
    return none;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/** When a start's VM last printed: the later of its files' last writes. */
function lastWritten(start: { started: string; stdoutPath?: string; stderrPath?: string }): number {
  const times = [start.stdoutPath, start.stderrPath].flatMap((file) => {
    try {
      return file === undefined ? [] : [fs.statSync(file).mtimeMs];
    } catch {
      return [];
    }
  });
  return Math.max(Date.parse(start.started), ...times);
}
