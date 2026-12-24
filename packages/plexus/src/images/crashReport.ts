/**
 * What a Pharo VM wrote in `crash.dmp`, beside the image, when it crashed:
 * the signal or exception and its date, the C stack, then the stacks of the
 * Smalltalk processes, the active one first. The VM adds each report at the
 * end of the file, so what it wrote since a call is what lies past the size
 * the file had then. This reads the file, and writes nothing.
 */
import fs from "node:fs";
import path from "node:path";

/** What a VM's crash report says, as `crashReportSince` reads it. */
export interface CrashReport {
  /** The file the report is in. */
  file: string;
  /** What the report says of the crash; absent when nothing written since then reads as a report. */
  cause?: {
    /** The signal or the exception, as the VM names it: `Segmentation fault`, `STATUS_ACCESS_VIOLATION`. */
    signal: string;
    /** Its date, as the VM wrote it. */
    date: string;
    /**
     * The exception's code, as an exit code holds it; Windows only. A VM
     * whose log level the image raised also reports an exception that a
     * library then handles, so the report alone does not say that the VM
     * ended on it.
     */
    exceptionCode?: number;
    /** The first named frames of the C stack, without the VM's own reporting ones. */
    cFrames: string[];
    /** The first frames of the active Smalltalk process. */
    smalltalkFrames: string[];
    /** Whether that process has frames past those. */
    moreSmalltalkFrames: boolean;
  };
}

/** How many frames of each stack a report gives: the innermost. */
export const cFramesKept = 4;
export const smalltalkFramesKept = 6;
/**
 * How much of what was written since is read at once. A report grows with the
 * depth and the number of the processes; its cause is at its start.
 */
export const crashReportBytes = 32 * 1024 * 1024;
/** How much of a line is kept. */
const lineChars = 200;

function crashFile(imageDir: string): string {
  return path.join(imageDir, "crash.dmp");
}

/** How many bytes the image's crash file holds: 0 when there is none. */
export function crashFileSize(imageDir: string): number {
  try {
    return fs.statSync(crashFile(imageDir)).size;
  } catch {
    return 0;
  }
}

/**
 * The crash the VM reported since the image's crash file held `size` bytes;
 * nothing when it reported none. A file smaller than that was made
 * anew, and is read whole.
 */
export function crashReportSince(imageDir: string, size: number): CrashReport | undefined {
  const file = crashFile(imageDir);
  let fd: number | undefined;
  let written: string;
  try {
    // Opening a pipe would wait for a writer.
    if (!fs.statSync(file).isFile()) {
      return undefined;
    }
    fd = fs.openSync(file, "r");
    const now = fs.fstatSync(fd).size;
    if (now === size) {
      return undefined;
    }
    const from = now < size ? 0 : size;
    written = readAt(fd, from, Math.min(now - from, crashReportBytes));
    // On Windows, reports of exceptions the VM outlived may come before the
    // one that counts, which is the last: there the end is read, not the start.
    if (now - from > crashReportBytes && written.search(windowsStart) >= 0) {
      const end = readAt(fd, now - crashReportBytes, crashReportBytes);
      written = end.search(windowsStart) >= 0 ? end : written;
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
  const starts = reportStarts(written);
  const cause = crashCause(written, starts);
  if (cause !== undefined) {
    return { file, cause };
  }
  // Reports that were asked for say nothing of a crash.
  return starts.length > 0 ? undefined : { file };
}

/** A part of a file, one character a byte: no byte is refused, and what is kept is decoded. */
function readAt(fd: number, from: number, bytes: number): string {
  const buffer = Buffer.alloc(bytes);
  return buffer.toString("latin1", 0, fs.readSync(fd, buffer, 0, bytes, from));
}

// How a report starts. On Linux and macOS: "Segmentation fault Thu Dec 24
// 09:44:05 2026". On Windows: "STATUS_ACCESS_VIOLATION(-1073741819) at
// 0x00007fff40383d0a - 2026-12-24 10:36:16.046", or "Unknown Exception(-529697949) at ...".
const unixStart = / (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4}(?=\r?\n)/g;
const windowsStart = /^(\w+|Unknown Exception)\((-?\d+)\) at 0x[\da-f]+ - (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+)(?=\r?\n)/gim;

interface ReportStart {
  signal: string;
  date: string;
  exceptionCode?: number;
  at: number;
  /** Where its first line ends. */
  end: number;
}

function reportStarts(text: string): ReportStart[] {
  const starts: ReportStart[] = [];
  for (const match of text.matchAll(unixStart)) {
    const line = text.lastIndexOf("\n", match.index) + 1;
    const signal = text.slice(line, match.index);
    // The VM's name of a signal is short, and at the start of a line.
    if (signal.length > 0 && signal.length <= 100 && !/^\s/.test(signal)) {
      starts.push({ signal: shown(signal), date: match[0].trim(), at: line, end: match.index + match[0].length });
    }
  }
  for (const match of text.matchAll(windowsStart)) {
    const exceptionCode = Number(match[2]) >>> 0;
    starts.push({
      signal: match[1].includes(" ") ? `${match[1]} 0x${exceptionCode.toString(16).toUpperCase()}` : match[1],
      date: match[3],
      exceptionCode,
      at: match.index,
      end: match.index + match[0].length,
    });
  }
  return starts.sort((a, b) => a.at - b.at);
}

/**
 * The last of the reports that says why the VM ended. A report the VM did not
 * finish holds those after it: the VM crashed again while it wrote it, and
 * the cause is the first. One made on SIGUSR1 was asked for, and the VM runs
 * on. An error the VM found itself is reported as `VM Error`, then once more
 * as the abort that follows.
 */
function crashCause(text: string, starts: readonly ReportStart[]): CrashReport["cause"] {
  let cause: { start: ReportStart; body: string } | undefined;
  let unfinished = false;
  for (const [index, start] of starts.entries()) {
    const body = text.slice(start.end, starts[index + 1]?.at ?? text.length);
    if (!unfinished && !/^(SIGUSR1|User defined signal 1)/.test(start.signal) && !(cause?.start.signal === "VM Error" && /^Abort/.test(start.signal))) {
      cause = { start, body };
    }
    unfinished = !/^Most recent primitives/m.test(body) && (unfinished || cause?.start === start);
  }
  if (cause === undefined) {
    return undefined;
  }
  const { signal, date, exceptionCode } = cause.start;
  const smalltalk = smalltalkFrames(cause.body);
  return {
    signal,
    date,
    ...(exceptionCode === undefined ? {} : { exceptionCode }),
    cFrames: cFrames(cause.body).slice(0, cFramesKept),
    smalltalkFrames: smalltalk.slice(0, smalltalkFramesKept),
    moreSmalltalkFrames: smalltalk.length > smalltalkFramesKept,
  };
}

/** The whole lines after the one that starts with `heading`, up to `count` of them; a last line cut short is left out. */
function linesAfter(body: string, heading: RegExp, count: number): string[] {
  const found = heading.exec(body);
  if (found === null) {
    return [];
  }
  const lines: string[] = [];
  let at = body.indexOf("\n", found.index) + 1;
  while (at > 0 && lines.length < count) {
    const end = body.indexOf("\n", at);
    if (end < 0) {
      break;
    }
    lines.push(body.slice(at, Math.min(end, at + 1_000)).replace(/\r$/, ""));
    at = end + 1;
  }
  return lines;
}

interface CFrame {
  /** The function's name; empty when the VM could not name it. */
  name: string;
  address: string;
  text: string;
}

// *0   libPharoVMCore.dylib   0x000000010da3a759 markAndTrace + 1097
const macFrame = /^\*?\d+ +(\S.*?) +0x([\da-f]+) (.+?)( \+ \d+)?$/i;
// */vms/140-x64/lib/libPharoVMCore.so(doReport+0x137) [0x7f0511cbb0a7]
const linuxFrame = /^\*?(\/.*?)\(([^()]*?)(\+0x[\da-f]+)?\) ?\[0x([\da-f]+)\]$/i;
// [0x00007FFF40383D0A] primitiveWorkerExtractReturnValue, where a frame with
// no name does not end its line.
const windowsFrame = /\[0x([\da-f]+)\] ?(not a method|[^[]*)/gi;

/**
 * The named frames of the C stack, the innermost first. On Linux and macOS
 * the stack holds the frames that wrote the report too, between the frame the
 * signal stopped and those that called it: they are left out, as are those by
 * which a process sends itself the signal of an abort. On Windows it starts
 * with those by which the system passes an exception on, left out too.
 */
function cFrames(body: string): string[] {
  const frames: CFrame[] = [];
  for (const line of linesAfter(body, /^C stack backtrace/m, 200)) {
    if (/^All Smalltalk|^Smalltalk stack/.test(line)) {
      break;
    }
    const mac = macFrame.exec(line);
    const linux = linuxFrame.exec(line);
    if (linux !== null) {
      const [, library, name, offset = "", address] = linux;
      frames.push({ name, address, text: `${library.slice(library.lastIndexOf("/") + 1)}(${name}${offset})` });
    } else if (mac !== null) {
      const [, library, address, name, offset = ""] = mac;
      frames.push({ name: name.startsWith("0x") ? "" : name, address, text: `${library} ${name}${offset}` });
    } else if (line.startsWith("[0x")) {
      for (const [, address, name] of line.matchAll(windowsFrame)) {
        const named = name === "not a method" ? "" : name.trim();
        frames.push({ name: named, address, text: named });
      }
    }
  }

  const report = frames.slice(0, 6).findIndex((frame) => frame.name === "doReport");
  if (report >= 0) {
    const handler = frames[report + 1]?.name ?? "";
    // The handler, then the system's frame that called it.
    const own = report + (handler.startsWith("sig") ? 3 : 2);
    const stopped = handler.startsWith("sig") ? [frames[0]] : [];
    frames.splice(0, frames[own]?.address === stopped[0]?.address ? own + 1 : own, ...stopped);
  }
  frames.splice(0, frames.slice(0, 8).findIndex((frame) => /^(KiUserExceptionDispatcher|RtlRaiseException)$/.test(frame.name)) + 1);
  while (/^(_*pthread_kill\w*|raise|gsignal)$/.test(frames[0]?.name ?? "")) {
    frames.shift();
  }
  // Where the VM stopped is worth its library alone; a caller is not.
  return frames.filter((frame, index) => frame.name !== "" || (index === 0 && frame.text.includes("("))).map((frame) => shown(frame.text));
}

// 0x30003fdb8 M LibC>px 0x10000b29918: a(n) LibC
const smalltalkFrame = /^\s+0x[\da-f]+ \w +(.*)$/i;

/**
 * The frames of the first process listed, the active one: their methods,
 * without the address of each and its receiver.
 */
function smalltalkFrames(body: string): string[] {
  const frames: string[] = [];
  const [first, ...lines] = linesAfter(body, /^(?:All )?Smalltalk (?:process )?stack/m, smalltalkFramesKept + 2);
  if (first === undefined) {
    return frames;
  }
  for (const line of /^Process\b/.test(first) ? lines : [first, ...lines]) {
    const frame = smalltalkFrame.exec(line);
    if (frame === null) {
      break;
    }
    frames.push(shown(frame[1].replace(/ 0x[\da-f]+[:=].*$/i, "")));
  }
  return frames;
}

/** A line as the answer gives it: decoded, with no control character, and cut to its head. */
function shown(line: string): string {
  const text = Buffer.from(line, "latin1")
    .toString("utf8")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim();
  return text.length <= lineChars ? text : `${text.slice(0, lineChars - 1)}…`;
}
