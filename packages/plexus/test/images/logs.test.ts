import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PlexusError } from "../../src/errors.js";
import { debugLogBytes, debugLogEntries, entriesKept, framesKept, loggedError, logs } from "../../src/images/logs.js";
import { FakeLauncher, tempHome, testContext, writeLauncherImage } from "../support/fakeLauncher.js";

/** An entry as Pharo writes it: the marker, the error, its date, the VM, the image and the stack. */
function entry(error: string, date: string, frames: string[] = ["UndefinedObject>>DoIt"]): string {
  return ["THERE_BE_DRAGONS_HERE", error, date, "", "VM: Mac OS - arm64 - 1000", "", "Image: Pharo-14.0.0", "", ...frames, ""].join("\n");
}

const notice = "=".repeat(79) + "\nNotice: Errors in script loaded from start.st\n" + "=".repeat(79) + "\n";
// Local times, as the log writes them.
const at = (day: number, hour: number, minute: number, second = 0, ms = 0) =>
  new Date(2026, 10, day, hour, minute, second, ms).toISOString();

function store(): { home: string; launcher: FakeLauncher; logsDir: string } {
  const home = tempHome();
  const launcher = new FakeLauncher(home);
  writeLauncherImage(launcher.imageDir("Lab-dev"), "Lab-dev");
  writeLauncherImage(launcher.imageDir("Lab-old"), "Lab-old");
  const logsDir = path.join(home, "profiles", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  return { home, launcher, logsDir };
}

// A start's stamp in its logs' names, from a local time.
const stamp = (time: string) => time.replace(/[:.]/g, "-");

function startLog(logsDir: string, stamp: string, disk: string, out: string, err: string, written: string): void {
  for (const [kind, text] of [["out", out], ["err", err]]) {
    const file = path.join(logsDir, `${stamp}-${disk}-launch.${kind}.log`);
    fs.writeFileSync(file, text);
    fs.utimesSync(file, new Date(written), new Date(written));
  }
}

describe("debugLogEntries", () => {
  it("reads each dated entry up to the next one or a notice, in this machine's local time", () => {
    const text =
      entry("Error: first", "2 November 2026 9:00:00 am") +
      notice +
      "THERE_BE_DRAGONS_HERE\r\nError: undated\r\nno date here\r\n" +
      entry("MessageNotUnderstood: Parser>>tokens", "3 November 2026 3:02:01.25 pm").replaceAll("\n", "\r\n") +
      entry("Error: at noon", "3 November 2026 12:00:00.797416 pm");
    const entries = debugLogEntries(text);
    expect(entries.map((each) => [new Date(each.time).toISOString(), each.text.split("\n")[0]])).toEqual([
      [at(2, 9, 0), "Error: first"],
      [at(3, 15, 2, 1, 250), "MessageNotUnderstood: Parser>>tokens"],
      [at(3, 12, 0, 0, 797), "Error: at noon"],
    ]);
    expect(entries[0].text).not.toContain("Notice");
    expect(entries[0].text.endsWith("UndefinedObject>>DoIt")).toBe(true);
  });

  it("finds the date after an error whose message runs over several lines", () => {
    const [failure] = debugLogEntries(entry("TestFailure: Got 'a\nb' instead of 'a\n\tb'.", "3 November 2026 1:00:00.1 pm"));
    expect(new Date(failure.time).toISOString()).toBe(at(3, 13, 0, 0, 100));
    expect(failure.text.startsWith("TestFailure: Got 'a\nb' instead of 'a\n\tb'.\n3 November 2026")).toBe(true);
  });

  it("reads a date at an exact minute, which Pharo writes without seconds", () => {
    const [error] = debugLogEntries(entry("Error: on the minute", "3 November 2026 3:02 pm"));
    expect(new Date(error.time).toISOString()).toBe(at(3, 15, 2));
  });

  it("reads the hour clocks repeat when they go back as the second one after an entry in the first", () => {
    const zone = process.env.TZ;
    process.env.TZ = "Europe/Paris";
    try {
      const entries = debugLogEntries(
        entry("Error: first time round", "25 October 2026 2:50:00 am") + entry("Error: second time round", "25 October 2026 2:10:00 am"),
      );
      expect(entries.map((each) => new Date(each.time).toISOString())).toEqual(["2026-10-25T00:50:00.000Z", "2026-10-25T01:10:00.000Z"]);
    } finally {
      if (zone === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = zone;
      }
    }
  });

  it("finds the date above the VM's line even when the message holds a VM line, a date or a rule", () => {
    const message = "Error: bad config\nVM: options were wrong\n" + "=".repeat(20) + "\n2 November 2026 1:00:00 am";
    const [error] = debugLogEntries(entry(message, "3 November 2026 1:00:00 pm") + notice);
    expect(new Date(error.time).toISOString()).toBe(at(3, 13, 0));
    expect(error.text.startsWith(message)).toBe(true);
    expect(error.text).not.toContain("Notice");
  });
});

describe("logs", () => {
  it("answers each image's debug log entries and start output in the range", async () => {
    const { home, launcher, logsDir } = store();
    fs.writeFileSync(
      path.join(launcher.imageDir("Lab-dev"), "PharoDebug.log"),
      entry("Error: before", "3 November 2026 9:00:00 am") +
        entry("Error: in it", "3 November 2026 3:02:01 pm", ["Parser>>parse", "\tReceiver: a Parser"]) +
        notice,
    );
    // A start before the range whose VM still printed in it, one after it, and the other image's.
    startLog(logsDir, stamp(at(3, 8, 0)), "Lab-dev", "loaded\n", "", at(3, 15, 30));
    startLog(logsDir, stamp(at(4, 8, 0)), "Lab-dev", "later\n", "", at(4, 9, 0));
    startLog(logsDir, stamp(at(3, 8, 0)), "Lab-old", "", "crashed\n", at(3, 8, 0, 5));

    const answer = await logs(testContext(home, launcher, { scope: "Lab" }), undefined, {
      from: at(3, 15, 0),
      to: new Date(at(3, 16, 0)),
    });
    expect(answer).toEqual([
      {
        name: "dev",
        debugLog: [
          {
            time: at(3, 15, 2, 1),
            text: [
              "Error: in it",
              "3 November 2026 3:02:01 pm",
              "",
              "VM: Mac OS - arm64 - 1000",
              "",
              "Image: Pharo-14.0.0",
              "",
              "Parser>>parse",
              "\tReceiver: a Parser",
            ].join("\n"),
          },
        ],
        starts: [{ started: at(3, 8, 0), stdout: "loaded" }],
      },
      { name: "old", debugLog: [], starts: [] },
    ]);
  });

  it("keeps the last entries of the range, each cut to its head, and the end of each start's output", async () => {
    const { home, launcher, logsDir } = store();
    const many = Array.from({ length: entriesKept + 2 }, (_, i) =>
      entry(`Error: ${i}`, `3 November 2026 ${i + 1}:00:00 am`, i === entriesKept + 1 ? Array(1000).fill("Object>>frame") : undefined),
    );
    fs.writeFileSync(path.join(launcher.imageDir("Lab-dev"), "PharoDebug.log"), many.join(""));
    startLog(logsDir, "2026-11-03T08-00-00-000Z", "Lab-dev", "line\n".repeat(1000) + "the end\n", "", "2026-11-03T09:00:00Z");

    const [dev] = await logs(testContext(home, launcher, { scope: "Lab" }), "dev");
    expect(dev.earlierEntries).toBe(2);
    expect(dev.debugLog.map((each) => each.text.split("\n")[0])).toEqual(
      Array.from({ length: entriesKept }, (_, i) => `Error: ${i + 2}`),
    );
    const long = dev.debugLog.at(-1)!.text;
    expect(long.length).toBeLessThan(3100);
    expect(long).toMatch(/\nObject>>frame\n\[the rest of this entry is cut\]$/);
    const out = dev.starts[0].stdout!;
    expect(out).toMatch(/^\[what came before is cut\]\nline\n/);
    expect(out.endsWith("line\nthe end")).toBe(true);
    expect(dev.starts[0]).not.toHaveProperty("stderr");
  });

  it("reads the end of a log too big to read whole", async () => {
    const { home, launcher } = store();
    const filler = "x".repeat(1023) + "\n";
    fs.writeFileSync(
      path.join(launcher.imageDir("Lab-dev"), "PharoDebug.log"),
      entry("Error: at the start", "3 November 2026 9:00:00 am") +
        filler.repeat(debugLogBytes / filler.length + 1) +
        entry("Error: at the end", "3 November 2026 3:00:00 pm"),
    );
    const [dev] = await logs(testContext(home, launcher, { scope: "Lab" }), "dev");
    expect(dev.debugLog.map((each) => each.text.split("\n")[0])).toEqual(["Error: at the end"]);
    expect(dev.debugLogFrom).toBe(at(3, 15, 0));
    fs.writeFileSync(path.join(launcher.imageDir("Lab-old"), "PharoDebug.log"), entry("Error: small", "3 November 2026 9:00:00 am"));
    const [whole] = await logs(testContext(home, launcher, { scope: "Lab" }), "old");
    expect(whole.debugLog).toHaveLength(1);
    expect(whole).not.toHaveProperty("debugLogFrom");
  });

  it("answers nothing of a debug log that is a directory", async () => {
    const { home, launcher } = store();
    fs.mkdirSync(path.join(launcher.imageDir("Lab-dev"), "PharoDebug.log"));
    expect((await logs(testContext(home, launcher, { scope: "Lab" }), "dev"))[0].debugLog).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("answers nothing of a debug log that is a pipe, without waiting for a writer", async () => {
    const { home, launcher } = store();
    execFileSync("mkfifo", [path.join(launcher.imageDir("Lab-dev"), "PharoDebug.log")]);
    expect((await logs(testContext(home, launcher, { scope: "Lab" }), "dev"))[0].debugLog).toEqual([]);
  });

  it("says a start's output is cut even when what is left is short", async () => {
    const { home, launcher, logsDir } = store();
    startLog(logsDir, stamp(at(3, 8, 0)), "Lab-dev", "", "FATAL: first line\n" + "x".repeat(10_000) + "\n".repeat(7_000), at(3, 9, 0));
    const [dev] = await logs(testContext(home, launcher, { scope: "Lab" }), "dev");
    expect(dev.starts[0].stderr).toMatch(/^\[what came before is cut\]\n/);
  });

  it("reads a day alone as this machine's day, as the log's dates are", async () => {
    const { home, launcher } = store();
    fs.writeFileSync(
      path.join(launcher.imageDir("Lab-dev"), "PharoDebug.log"),
      entry("Error: night before", "2 November 2026 11:30:00 pm") +
        entry("Error: just after midnight", "3 November 2026 12:30:00 am") +
        entry("Error: late", "3 November 2026 11:30:00 pm") +
        entry("Error: next day", "4 November 2026 12:30:00 am"),
    );
    const [dev] = await logs(testContext(home, launcher, { scope: "Lab" }), "dev", { from: "2026-11-03", to: " 2026-11-03 " });
    expect(dev.debugLog.map((each) => each.text.split("\n")[0])).toEqual(["Error: just after midnight", "Error: late"]);
  });

  it("refuses an image that is not there and a range that cannot be read", async () => {
    const { home, launcher } = store();
    const context = testContext(home, launcher, { scope: "Lab" });
    await expect(logs(context, "gone")).rejects.toMatchObject({ code: "no-such-image" });
    await expect(logs(context, "dev", { from: "yesterday" })).rejects.toThrow(
      new PlexusError("invalid-arguments", "from is a date and time such as 2026-11-03T14:05:00Z, not yesterday."),
    );
    for (const from of ["Nov 3", "1", "03/11/2026", "2026-02-30", "2026-13-01", "2026-11-31T10:00"]) {
      await expect(logs(context, "dev", { from })).rejects.toMatchObject({ code: "invalid-arguments" });
    }
    await expect(logs(context, "dev", { from: "2026-11-04", to: "2026-11-03" })).rejects.toMatchObject({
      code: "invalid-arguments",
    });
  });

  it("answers an image that logged nothing with nothing", async () => {
    const { home, launcher } = store();
    expect(await logs(testContext(home, launcher, { scope: "Lab" }), "dev")).toEqual([
      { name: "dev", debugLog: [], starts: [] },
    ]);
  });
});

/**
 * The entry Pharo 14 wrote when a process an evaluate forked, `[ self halt ]
 * forkAt: Processor userBackgroundPriority`, halted in a headless image: the
 * error, the detailed frames, the plain stack, and the other processes.
 */
const haltEntry = `THERE_BE_DRAGONS_HERE
Halt
21 December 2026 3:38:49.579343 pm

VM: Mac OS - arm64 - 1000 - CoInterpreter
StackToRegisterMappingCogit
v12.0.6-beta+0.bebdbaca8 - Commit: bebdbaca8 - Date: 2026-10-23 12:06:15 +0200

Image: Pharo-14.0.0+SNAPSHOT.build.825.sha.223e5fb58c6181e59abecdca077ddd9ca6be56e3 (64 Bit)

UndefinedObject(Object)>>halt
\tReceiver: nil
\tReceiver's instance variables: 
nil
\tArguments and temporary variables: 
x

[ ] in UndefinedObject>>DoIt
\tReceiver: nil
\tReceiver's instance variables: 
nil
\tArguments and temporary variables: 
x


--- The full stack ---
UndefinedObject(Object)>>halt
[ ] in UndefinedObject>>DoIt
[ ] in FullBlockClosure(BlockClosure)>>newProcess
-------------------------------------------------------------------------------

Processes and their stacks: 
Process: a Process in AtomicSharedQueue>>waitForNewItems
  stack:

AtomicSharedQueue>>waitForNewItems
[ ] in FullBlockClosure(BlockClosure)>>newProcess
------------------------------

`;

/** What Pharo writes after an entry when it quits on it: the stacks of its processes. */
const processes = "\nProcesses and their stacks: \nProcess: a Process in Delay>>wait\n  stack:\n\nDelay>>wait\n------------------------------\n\n";

describe("loggedError", () => {
  const context = () => {
    const { home, launcher } = store();
    return { launcher, context: testContext(home, launcher, { scope: "Lab" }) };
  };
  // When the halt was logged, in the local time the log is read in: worked
  // out in each test, since a test above changes the time zone.
  const halted = () => new Date(2026, 11, 21, 15, 38, 49, 579).getTime();
  const debugLog = (launcher: FakeLauncher, text: string) =>
    fs.writeFileSync(path.join(launcher.imageDir("Lab-dev"), "PharoDebug.log"), text);

  it("reads the error and the plain stack of the entry the image quit on from then on", () => {
    const { launcher, context: images } = context();
    debugLog(launcher, entry("Error: at its start", "21 December 2026 3:00:00 pm") + processes + haltEntry);
    expect(loggedError(images, "dev", halted() - 1000)).toEqual({
      time: halted(),
      error: "Halt",
      frames: ["UndefinedObject(Object)>>halt", "[ ] in UndefinedObject>>DoIt", "[ ] in FullBlockClosure(BlockClosure)>>newProcess"],
      more: false,
    });
    expect(loggedError(images, "dev", halted() + 1)).toBeUndefined();
    expect(loggedError(images, "old", 0)).toBeUndefined();
  });

  it("reads nothing when the last entry is one the image did not quit on", () => {
    const { launcher, context: images } = context();
    // An image with a window logs an error and opens a debugger, and runs on.
    debugLog(launcher, haltEntry + entry("ZeroDivide", "21 December 2026 3:38:50 pm"));
    expect(debugLogEntries(haltEntry + entry("ZeroDivide", "21 December 2026 3:38:50 pm")).map((each) => each.quit)).toEqual([true, false]);
    expect(loggedError(images, "dev", halted() - 1000)).toBeUndefined();
  });

  it("keeps the first frames of a deep stack, past the mark of the fortieth, and says there are more", () => {
    const { launcher, context: images } = context();
    const frames = Array.from({ length: 45 }, (_, i) => `Game>>step${i + 1}`);
    // Pharo marks the fortieth frame with two lines of dashes, and stops after the two hundredth.
    frames.splice(39, 0, " - - - - - - - - - - - - - - -", "\t\t\t- - - - - - - - - - - - - - - - - -");
    const stack = ["--- The full stack ---", ...frames, `-- and more not shown --${"-".repeat(79)}`];
    debugLog(
      launcher,
      entry(`Error: a message\nover two lines, ${"long ".repeat(100)}`, "21 December 2026 3:38:49.579343 pm", ["Game>>step1", "\tReceiver: a Game", "", "", ...stack]) +
        processes,
    );
    const logged = loggedError(images, "dev", halted());
    expect(logged?.frames).toEqual(Array.from({ length: framesKept }, (_, i) => `Game>>step${i + 1}`));
    expect(logged?.more).toBe(true);
    expect(logged?.error.startsWith("Error: a message over two lines, long long")).toBe(true);
    expect(logged?.error.length).toBe(300);
    expect(logged?.error.endsWith("…")).toBe(true);
  });

  it("reads a block's frame that Pharo before 14 prints as its source, over several lines, as Pharo 14 prints it", () => {
    const { launcher, context: images } = context();
    const stack = [
      "--- The full stack ---",
      "SmallInteger>>/",
      "[ :each |",
      "\t\t| x |",
      "",
      "\t\tx := each / 0 ] in Game>>tick",
      "[ :n | n foo ] in Game>>start",
      "[ :n |",
      "\t| check |",
      "\tcheck := n.",
      "\t[ check ] value ] ] in OpalCompiler>>parse",
      // A block in doesNotUnderstand: ends with the selector sent, before Pharo 14 and since.
      "[ :each |",
      "\teach foo ] in Proxy>>doesNotUnderstand: #bar",
      "[ ] in Proxy>>doesNotUnderstand: 'bar'",
      "BlockClosure>>newProcess",
      "-".repeat(79),
    ];
    debugLog(launcher, entry("ZeroDivide", "21 December 2026 3:38:49.579343 pm", ["SmallInteger>>/", "\tReceiver: 3", "", "", ...stack]) + processes);
    expect(loggedError(images, "dev", halted())).toMatchObject({
      frames: [
        "SmallInteger>>/",
        "[ ] in Game>>tick",
        "[ :n | n foo ] in Game>>start",
        "[ ] in OpalCompiler>>parse",
        "[ ] in Proxy>>doesNotUnderstand: #bar",
        "[ ] in Proxy>>doesNotUnderstand: 'bar'",
        "BlockClosure>>newProcess",
      ],
      more: false,
    });
  });

  it("says there are more frames when a block's frame does not end", () => {
    const { launcher, context: images } = context();
    const stack = ["--- The full stack ---", "Game>>tick", "[ :each |", "\teach foo", "Game>>start", "-".repeat(79)];
    debugLog(launcher, entry("ZeroDivide", "21 December 2026 3:38:49.579343 pm", ["Game>>tick", "", "", ...stack]) + processes);
    expect(loggedError(images, "dev", halted())).toMatchObject({ frames: ["Game>>tick"], more: true });
  });

  it("reads the error alone of an entry with no plain stack", () => {
    const { launcher, context: images } = context();
    debugLog(launcher, entry("Halt", "21 December 2026 3:38:49.579343 pm") + processes);
    expect(loggedError(images, "dev", halted())).toEqual({ time: halted(), error: "Halt", frames: [], more: true });
  });
});
