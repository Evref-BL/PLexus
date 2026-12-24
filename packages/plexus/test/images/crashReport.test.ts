import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  crashFileSize,
  crashReportBytes,
  crashReportSince,
  type CrashReport,
} from "../../src/images/crashReport.js";
import { tempHome } from "../support/fakeLauncher.js";

const vmLines = "\n\n/vms/140-x64/lib/pharo\nPharoVM version:5.0-Pharo v12.0.1 built on Nov 24 2026 13:42:01\n\n";
const registers = "\trax 0x00000010 rbx 0x00000000 rcx 0x7f334fb74d60 rdx 0x00000001\n\trip 0x7f334f86d441\n";
const library = "/vms/140-x64/lib/libPharoVMCore.so";
const processes = [
  "Process        0x361059610 priority 40",
  "       0x30003fd68 I TFSameThreadRunner>invokeFunction:withArguments: 0x10000b298d0: a(n) TFSameThreadRunner",
  "       0x30003fdb8 M [] in LibC(FFILibrary)>px 0x10000b29918: a(n) LibC",
  "       0x30003fe18 M SmallInteger(Integer)>timesRepeat: 0xc3501=100000",
  "     0x100032e7818 s [] in CleanBlockClosure(BlockClosure)>newProcess",
  "",
  "processes at priority 10",
  "Process        0x3600004b8 priority 10",
  "       0x30007ff60 M ProcessorScheduler class>idleProcess 0x10000011d38: a(n) ProcessorScheduler class",
  "",
];
const ending = (signal: string) =>
  `Most recent primitives\nwait\nprimLoadSymbol:module:\n\nstack page bytes 16384 available headroom 13768 minimum unused headroom 14208\n\n\t(${signal})\n`;

/** A report as the VM writes it on Linux. */
function linux(signal: string, date: string, frames: string[], smalltalk = processes): string {
  return `\n${signal} ${date}${vmLines}C stack backtrace & registers:\n${registers}*${frames.join("\n")}\n[0x0]\n\n\nAll Smalltalk process stacks (active first):\n${smalltalk.join("\n")}\n${ending(signal)}`;
}

/** The frames of a signal's report on Linux: where it stopped, those that report it, then `callers`. */
const signalled = (at: string, callers: string[]) => [
  at,
  `${library}(+0xbad5c) [0x7f0511cbad5c]`,
  `${library}(doReport+0x137) [0x7f0511cbb0a7]`,
  `${library}(sigsegv+0x14) [0x7f0511cbb1c4]`,
  "/usr/lib/x86_64-linux-gnu/libc.so.6(+0x47dd0) [0x7f0511847dd0]",
  at,
  ...callers,
];
const at1 = "Thu Dec 24 09:44:05 2026";
const at2 = "Thu Dec 24 09:44:06 2026";
const segmentation = (date: string) =>
  linux("Segmentation fault", date, signalled(`${library}(+0x6d441) [0x7f0511c6d441]`, [`${library}(+0xac37c) [0x7f0511cac37c]`, `${library}(interpret+0x222) [0x7f0511caff02]`]));

/** A report as the VM writes it on Windows. */
const windows = (exception: string, date: string) =>
  [
    "",
    `${exception} at 0x00007fff40383d0a - ${date}`,
    "",
    "C stack backtrace & registers:",
    "",
    "Registers:",
    "\trip 0x00007fff40391a75",
    "",
    "C Callstack:",
    "",
    "[0x00007FFF40383D0A] primitiveWorkerExtractReturnValue",
    "[0x00007FF6C41E15D3] not a method[0x00007FF6C41E10DD] not a method[0x00007FF85942DDA7] BaseThreadInitThunk",
    "[0x00007FF85A5F9C6C] RtlUserThreadStart",
    "",
    "All Smalltalk process stacks (active first):",
    ...processes,
    "Most recent primitives",
    "wait",
    "uint8AtOffset:",
    "",
  ].join("\r\n");

/** What is read of an image's crash file that held `before` when the call was sent, and now holds `now`. */
function read(now: string | Buffer, before = ""): CrashReport | undefined {
  const dir = path.join(tempHome(), "image");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "crash.dmp");
  if (before !== "") {
    fs.writeFileSync(file, before);
  }
  const size = crashFileSize(dir);
  fs.writeFileSync(file, now);
  const report = crashReportSince(dir, size);
  if (report !== undefined) {
    expect(report.file).toBe(file);
  }
  return report;
}

describe("crashReportSince", () => {
  it("reads the signal, its date and the first frames, without those that wrote the report", () => {
    expect(read(segmentation(at1))?.cause).toEqual({
      signal: "Segmentation fault",
      date: at1,
      cFrames: ["libPharoVMCore.so(+0x6d441)", "libPharoVMCore.so(interpret+0x222)"],
      smalltalkFrames: [
        "TFSameThreadRunner>invokeFunction:withArguments:",
        "[] in LibC(FFILibrary)>px",
        "SmallInteger(Integer)>timesRepeat:",
        "[] in CleanBlockClosure(BlockClosure)>newProcess",
      ],
      moreSmalltalkFrames: false,
    });
  });

  it("starts an abort's C stack where the abort was asked for", () => {
    const libc = "/usr/lib/x86_64-linux-gnu/libc.so.6";
    const abort = signalled(`${libc}(pthread_kill+0x11c) [0x7f64c32ae20c]`, [
      `${libc}(gsignal+0x1e) [0x7f64c3247c9e]`,
      `${libc}(abort+0x27) [0x7f64c32288ec]`,
      `${library}(interpret+0x222) [0x7f64c36aff02]`,
    ]);
    expect(read(linux("Aborted", at1, abort))?.cause?.cFrames).toEqual(["libc.so.6(abort+0x27)", "libPharoVMCore.so(interpret+0x222)"]);
  });

  it("reads a report of macOS, whose innermost frame may be code in no library", () => {
    const mac = (first: string) =>
      [
        "",
        `Segmentation fault: 11 ${at1}`,
        "",
        "C stack backtrace & registers:",
        "\trip 0x000000032005d7f9",
        `*0   ${first}`,
        "1   libPharoVMCore.dylib                0x00000001068b4031 reportStackState + 305",
        "2   libPharoVMCore.dylib                0x00000001068b3e8e doReport + 142",
        "3   libPharoVMCore.dylib                0x00000001068b41f9 sigsegv + 25",
        "4   libsystem_platform.dylib            0x00007ff816b7631d _sigtramp + 29",
        "5   ???                                 0x0000000000000000 0x0 + 0",
        "6   libPharoVMCore.dylib                0x000000010da352e9 markObjects + 1433",
        "",
        "",
      ].join("\n");
    const named = read(mac("libPharoVMCore.dylib                0x000000010da3a759 markAndTrace + 1097"))?.cause;
    expect(named?.signal).toBe("Segmentation fault: 11");
    expect(named?.cFrames).toEqual(["libPharoVMCore.dylib markAndTrace + 1097", "libPharoVMCore.dylib markObjects + 1433"]);
    const unnamed = read(mac("???                                 0x000000032005d7f9 0x0 + 13422155769"))?.cause;
    expect(unnamed?.cFrames).toEqual(["libPharoVMCore.dylib markObjects + 1433"]);
  });

  it("reads a report of Windows, with the exception's code as an exit code holds it", () => {
    expect(read(windows("STATUS_ACCESS_VIOLATION(-1073741819)", "2026-12-24 10:36:16.046"))?.cause).toMatchObject({
      signal: "STATUS_ACCESS_VIOLATION",
      date: "2026-12-24 10:36:16.046",
      exceptionCode: 0xc0000005,
      cFrames: ["primitiveWorkerExtractReturnValue", "BaseThreadInitThunk", "RtlUserThreadStart"],
      smalltalkFrames: expect.arrayContaining(["TFSameThreadRunner>invokeFunction:withArguments:"]),
    });
  });

  it("leaves out the frames by which Windows passes an exception on", () => {
    const own = (passing: string[]) =>
      read(
        windows("STATUS_ACCESS_VIOLATION(-1073741819)", "2026-12-24 10:36:16.046").replace(
          "[0x00007FFF40383D0A]",
          () => [...passing.map((name) => `[0x00007FF85A6A1C10] ${name}`), "[0x00007FFF40383D0A]"].join("\r\n"),
        ),
      )?.cause?.cFrames;
    const callers = ["primitiveWorkerExtractReturnValue", "BaseThreadInitThunk", "RtlUserThreadStart"];
    expect(own(["RtlWow64GetCurrentMachine", "KiUserExceptionDispatcher"])).toEqual(callers);
    expect(own(["RtlWow64GetCurrentMachine", "RtlRaiseException"])).toEqual(callers);
  });

  it("gives the code of an exception the VM has no name for", () => {
    expect(read(windows("Unknown Exception(-529697949)", "2026-12-24 10:36:16.046"))?.cause).toMatchObject({
      signal: "Unknown Exception 0xE06D7363",
      exceptionCode: 0xe06d7363,
    });
  });

  it("reads only what was written since, and the last report of it", () => {
    const old = linux("Illegal instruction", at1, [`${library}(old+0x1) [0x1]`]);
    expect(read(old, old)).toBeUndefined();
    // Dated in the same second, as a VM that crashes at once can be.
    expect(read(old + segmentation(at1), old)?.cause?.signal).toBe("Segmentation fault");
    expect(read(segmentation(at1) + linux("Bus error", at2, [`${library}(b+0x1) [0x1]`]))?.cause?.signal).toBe("Bus error");
    // A file made anew holds nothing of the one before.
    expect(read(segmentation(at2), old.repeat(20))?.cause?.date).toBe(at2);
  });

  it("gives the first crash when the VM crashed again while it reported it", () => {
    const cut = segmentation(at1).replace(/\nprocesses at priority 10[^]*$/, "\n");
    const report = read(cut + linux("Bus error", at1, [`${library}(printing+0x1) [0x1]`]))?.cause;
    expect(report?.signal).toBe("Segmentation fault");
    // As on Linux when the second crash writes nothing: no Smalltalk stack.
    const cOnly = segmentation(at1).replace(/\n\n\nAll Smalltalk[^]*$/, "\n");
    expect(read(cOnly)?.cause).toMatchObject({ signal: "Segmentation fault", cFrames: ["libPharoVMCore.so(+0x6d441)", "libPharoVMCore.so(interpret+0x222)"], smalltalkFrames: [] });
  });

  it("passes over a report the VM was asked for, and over the abort that ends an error it found", () => {
    const asked = linux("SIGUSR1", at1, [`${library}(x+0x1) [0x1]`]);
    expect(read(asked)).toBeUndefined();
    expect(read(segmentation(at1) + asked)?.cause?.signal).toBe("Segmentation fault");
    const own = [
      `${library}(printStatusAfterError+0x24) [0x7f1efd4bb284]`,
      `${library}(+0xbad5c) [0x7f1efd4bad5c]`,
      `${library}(doReport+0x137) [0x7f1efd4bb0a7]`,
      `${library}(printStatusAfterError+0x3d) [0x7f1efd4bb29d]`,
      `${library}(error+0x53) [0x7f1efd41dcd3]`,
      `${library}(growHeap+0x9) [0x7f1efd41d000]`,
    ];
    expect(read(linux("VM Error", at1, own) + linux("Aborted", at1, own))?.cause).toMatchObject({
      signal: "VM Error",
      cFrames: ["libPharoVMCore.so(error+0x53)", "libPharoVMCore.so(growHeap+0x9)"],
    });
  });

  it("reads what it can of a report that is cut, at whatever byte", () => {
    for (const whole of [segmentation(at1), windows("STATUS_ACCESS_VIOLATION(-1073741819)", "2026-12-24 10:36:16.046")]) {
      const all = read(whole)!.cause!;
      const dir = tempHome();
      for (let length = 1; length < whole.length; length += 23) {
        fs.writeFileSync(path.join(dir, "crash.dmp"), whole.slice(0, length));
        const cause = crashReportSince(dir, 0)?.cause;
        if (cause !== undefined) {
          expect([cause.signal, cause.date]).toEqual([all.signal, all.date]);
          expect(all.cFrames.slice(0, cause.cFrames.length)).toEqual(cause.cFrames);
          expect(all.smalltalkFrames.slice(0, cause.smalltalkFrames.length)).toEqual(cause.smalltalkFrames);
        }
      }
    }
  });

  it("gives the file alone when nothing in it reads as a report", () => {
    for (const other of [Buffer.from(segmentation(at1), "utf16le"), Buffer.from([0, 255, 10, 13, 200]), "Segmentation fault"]) {
      expect(read(other)).not.toHaveProperty("cause");
    }
    expect(read("")).toBeUndefined();
  });

  it("reads nothing where there is no file, or something else", () => {
    const dir = path.join(tempHome(), "image");
    fs.mkdirSync(path.join(dir, "crash.dmp"), { recursive: true });
    expect(crashReportSince(dir, 0)).toBeUndefined();
    expect(crashReportSince(path.join(dir, "none"), 0)).toBeUndefined();
    expect(crashFileSize(path.join(dir, "none"))).toBe(0);
  });

  it("decodes a line, and keeps it to one line of a bounded length", () => {
    const smalltalk = ["Process        0x1 priority 40", `       0x2 M Café>${"x".repeat(500)}\u001b[31m: 0x3: a(n) Café`, ""];
    const [frame] = read(linux("Segmentation fault", at1, [`${library}(a+0x1) [0x1]`], smalltalk))!.cause!.smalltalkFrames;
    expect(frame).toMatch(/^Café>x+…$/);
    expect(frame.length).toBe(200);
  });

  it("reads a file past what it reads of one in bounded time", () => {
    const dir = path.join(tempHome(), "image");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "crash.dmp");
    // One very deep process, then a line without end.
    const frame = "       0x30003fdb8 M Game>descend: 0x10000b29918: a(n) Game\n";
    const deep = segmentation(at1).replace("\nprocesses at priority 10", `${frame.repeat(300_000)}\nprocesses at priority 10`);
    fs.writeFileSync(file, deep);
    fs.appendFileSync(file, Buffer.alloc(crashReportBytes, "(Mon /a"));
    const started = performance.now();
    expect(crashReportSince(dir, 0)?.cause).toMatchObject({ signal: "Segmentation fault" });
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("reads the last report of Windows past any number of exceptions the VM outlived", () => {
    const dir = path.join(tempHome(), "image");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "crash.dmp");
    const outlived = windows("STATUS_ACCESS_VIOLATION(-1073741819)", "2026-12-24 10:36:16.046").replace("primitiveWorkerExtractReturnValue", "IsBadReadPtr");
    fs.writeFileSync(file, outlived.repeat(Math.ceil(crashReportBytes / outlived.length) + 1));
    fs.appendFileSync(file, windows("STATUS_ACCESS_VIOLATION(-1073741819)", "2026-12-24 10:40:00.000"));
    const started = performance.now();
    expect(crashReportSince(dir, 0)?.cause).toMatchObject({
      date: "2026-12-24 10:40:00.000",
      cFrames: ["primitiveWorkerExtractReturnValue", "BaseThreadInitThunk", "RtlUserThreadStart"],
    });
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});
