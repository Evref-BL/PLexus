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

function instant(given: string | Date | undefined, option: string): number {
  if (given === undefined) {
    return option === "from" ? -Infinity : Infinity;
  }
  const time = given instanceof Date ? given.getTime() : Date.parse(given);
  if (Number.isNaN(time)) {
    throw new PlexusError("invalid-arguments", `${option} is a date and time such as 2026-11-03T14:05:00Z, not ${String(given)}.`);
  }
  return time;
}

function logsOf(files: ImageFiles, logsDir: string, from: number, to: number): ImageLogs {
  const dated = debugLogEntries(readText(path.join(files.dir, "PharoDebug.log"))).filter(
    (entry) => entry.time >= from && entry.time <= to,
  );
  const kept = dated.slice(-entriesKept);
  const starts = launchLogsOf(logsDir, files.diskName)
    .filter((start) => Date.parse(start.started) <= to && lastWritten(start) >= from)
    .map((start): StartOutput => {
      const stdout = tail(readText(start.stdoutPath));
      const stderr = tail(readText(start.stderrPath));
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
 * the next entry or notice. Pharo starts each with a line of its own; one
 * whose date cannot be read is left out.
 */
export function debugLogEntries(text: string): Array<{ time: number; text: string }> {
  const entries: Array<{ time: number; text: string }> = [];
  for (const part of text.split(/^THERE_BE_DRAGONS_HERE\r?$/m).slice(1)) {
    const lines = part.replace(/^\r?\n/, "").split(/\r?\n/);
    const notice = lines.findIndex((line) => /^={10,}$/.test(line));
    const own = notice < 0 ? lines : lines.slice(0, notice);
    const date = dateLine.exec((own[1] ?? "").trim());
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

function readText(file: string | undefined): string {
  if (file === undefined) {
    return "";
  }
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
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
