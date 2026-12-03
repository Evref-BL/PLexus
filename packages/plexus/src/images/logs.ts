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
const isoTime = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

/**
 * A range's end in milliseconds. A day alone is this machine's day, as the
 * debug log's dates are: `from` its start, `to` its end.
 */
function instant(given: string | Date | undefined, option: string): number {
  if (given === undefined) {
    return option === "from" ? -Infinity : Infinity;
  }
  const iso = typeof given === "string" ? isoTime.exec(given.trim()) : null;
  const day = iso !== null && !/[T ]/i.test(given as string);
  const time =
    given instanceof Date
      ? given.getTime()
      : iso === null
        ? NaN
        : day
          ? new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]) + (option === "to" ? 1 : 0)).getTime() -
            (option === "to" ? 1 : 0)
          : Date.parse((given as string).trim().replace(" ", "T"));
  if (Number.isNaN(time)) {
    throw new PlexusError("invalid-arguments", `${option} is a date and time such as 2026-11-03T14:05:00Z, not ${String(given)}.`);
  }
  return time;
}

function logsOf(files: ImageFiles, logsDir: string, from: number, to: number): ImageLogs {
  const dated = debugLogEntries(readEnd(path.join(files.dir, "PharoDebug.log"), debugLogBytes)).filter(
    (entry) => entry.time >= from && entry.time <= to,
  );
  const kept = dated.slice(-entriesKept);
  const starts = launchLogsOf(logsDir, files.diskName)
    .filter((start) => Date.parse(start.started) <= to && lastWritten(start) >= from)
    .map((start): StartOutput => {
      const stdout = tail(readEnd(start.stdoutPath, outputChars * 4));
      const stderr = tail(readEnd(start.stderrPath, outputChars * 4));
      return { started: start.started, ...(stdout ? { stdout } : {}), ...(stderr ? { stderr } : {}) };
    });
  return {
    name: files.name,
    debugLog: kept.map((entry): DebugLogEntry => ({ time: new Date(entry.time).toISOString(), text: head(entry.text) })),
    ...(dated.length > kept.length ? { earlierEntries: dated.length - kept.length } : {}),
    starts,
  };
}

const months = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
// How Pharo dates an entry, in this machine's local time: 3 November 2026 3:02:01.25 pm.
const dateLine = new RegExp(String.raw`^(\d{1,2}) (${months.join("|")}) (\d{4}) (\d{1,2}):(\d{2}):(\d{2})(?:\.(\d+))? ([ap]m)$`);

/**
 * The dated entries of a debug log, each from the error it starts with to
 * the next entry or notice. Pharo starts each with a line of its own, then
 * the error, whose message may run over several lines, then the date, before
 * the VM's line. An entry whose date cannot be read is left out, as is the
 * text before the first entry, which may be the end of one cut off.
 */
export function debugLogEntries(text: string): Array<{ time: number; text: string }> {
  const entries: Array<{ time: number; text: string }> = [];
  for (const part of text.split(/^THERE_BE_DRAGONS_HERE\r?$/m).slice(1)) {
    const lines = part.replace(/^\r?\n/, "").split(/\r?\n/);
    const notice = lines.findIndex((line) => /^={10,}$/.test(line));
    const own = notice < 0 ? lines : lines.slice(0, notice);
    const vm = own.findIndex((line) => line.startsWith("VM: "));
    const date = own
      .slice(1, vm < 0 ? undefined : vm)
      .map((line) => dateLine.exec(line.trim()))
      .find((match) => match !== null);
    if (!date) {
      continue;
    }
    const [, day, month, year, hour, minute, second, fraction, half] = date;
    const time = new Date(
      Number(year),
      months.indexOf(month),
      Number(day),
      (Number(hour) % 12) + (half === "pm" ? 12 : 0),
      Number(minute),
      Number(second),
      Math.floor(Number(`0.${fraction ?? "0"}`) * 1000),
    ).getTime();
    entries.push({ time, text: own.join("\n").trimEnd() });
  }
  return entries;
}

function head(text: string): string {
  if (text.length <= entryChars) {
    return text;
  }
  return `${text.slice(0, entryChars).replace(/\n[^\n]*$/, "")}\n[the rest of this entry is cut]`;
}

function tail(text: string): string {
  const trimmed = text.trimEnd();
  if (trimmed.length <= outputChars) {
    return trimmed;
  }
  return `[what came before is cut]\n${trimmed.slice(-outputChars).replace(/^[^\n]*\n/, "")}`;
}

/** The last `bytes` of a file, or all of a smaller one; nothing when it cannot be read. */
function readEnd(file: string | undefined, bytes: number): string {
  if (file === undefined) {
    return "";
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } catch {
    return "";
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
