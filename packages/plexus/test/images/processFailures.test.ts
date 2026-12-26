import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { claimContent } from "../../src/images/claims.js";
import { processFailuresText, takeProcessFailures, type ProcessFailures } from "../../src/images/processFailures.js";
import { FakeLauncher, tempHome, testContext, writeLauncherImage } from "../support/fakeLauncher.js";

const failure = { error: "ZeroDivide", process: "probe", priority: 30, frames: ["SmallInteger>>/", "[ ] in Game>>play"], times: 1 };

function setup() {
  const home = tempHome();
  const launcher = new FakeLauncher(home);
  writeLauncherImage(launcher.imageDir("Scope-dev"), "Scope-dev");
  const plexus = path.join(launcher.imageDir("Scope-dev"), "plexus");
  fs.mkdirSync(plexus, { recursive: true });
  return {
    context: testContext(home, launcher, { scope: "Scope" }),
    plexus,
    write: (text: string) => fs.writeFileSync(path.join(plexus, "process-failures.json"), text),
  };
}

describe("takeProcessFailures", () => {
  /** What an image writes of a run: how many times each failure happened, by its id. */
  const written = (times: Record<string, number>, others = 0, run = "first") =>
    JSON.stringify({ run, failures: Object.entries(times).map(([id, each]) => ({ ...failure, id, times: each })), others });
  const once = { failures: [failure], others: 0 };

  it("gives what the image wrote once, and leaves the image's file as it is", () => {
    const { context, plexus, write } = setup();
    expect(takeProcessFailures(context, "dev")).toBeUndefined();
    write(written({ 1: 1 }, 2));
    expect(takeProcessFailures(context, "dev")).toEqual({ failures: [failure], others: 2 });
    expect(takeProcessFailures(context, "dev")).toBeUndefined();
    expect(fs.readdirSync(plexus).sort()).toEqual(["process-failures-told.json", "process-failures.json"]);
    expect(fs.readFileSync(path.join(plexus, "process-failures.json"), "utf8")).toBe(written({ 1: 1 }, 2));
  });

  it("gives only what happened since, though the image writes again what was told", () => {
    const { context, write } = setup();
    write(written({ 1: 1 }, 2));
    takeProcessFailures(context, "dev");
    write(written({ 1: 1, 2: 1 }, 2));
    expect(takeProcessFailures(context, "dev")).toEqual(once);
    write(written({ 1: 4, 2: 1 }, 5));
    expect(takeProcessFailures(context, "dev")).toEqual({ failures: [{ ...failure, times: 3 }], others: 3 });
    // The image forgot the first, told, and has another.
    write(written({ 2: 1, 3: 1 }, 5));
    expect(takeProcessFailures(context, "dev")).toEqual(once);
    expect(takeProcessFailures(context, "dev")).toBeUndefined();
  });

  it("takes nothing told in another run for told in this one", () => {
    const { context, write } = setup();
    write(written({ 1: 1 }));
    takeProcessFailures(context, "dev");
    write(written({ 1: 1 }, 0, "second"));
    expect(takeProcessFailures(context, "dev")).toEqual(once);
  });

  it("leaves to the next call what another process is telling, or what it could not say is told", () => {
    const { context, plexus, write } = setup();
    write(written({ 1: 1 }));
    const lock = path.join(plexus, "process-failures-told.json.lock");
    fs.writeFileSync(lock, claimContent(context));
    expect(takeProcessFailures(context, "dev")).toBeUndefined();
    fs.rmSync(lock);
    const spy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("held"), { code: "EPERM" });
    });
    expect(takeProcessFailures(context, "dev")).toBeUndefined();
    spy.mockRestore();
    expect(takeProcessFailures(context, "dev")).toEqual(once);
  });

  it("gives nothing of a file it cannot read", () => {
    const { context, write } = setup();
    for (const text of ["", "{", "null", "[]", '{"run":"first","failures":[{"error":1}],"others":0}']) {
      write(text);
      expect(takeProcessFailures(context, "dev"), text).toBeUndefined();
    }
  });
});

describe("processFailuresText", () => {
  it("says each error, the process it ended and its first frames, and how many more there were", () => {
    const failures: ProcessFailures = {
      failures: [failure, { ...failure, error: "Halt", process: " 283995392", frames: [], times: 200 }],
      others: 195,
    };
    expect(processFailuresText("dev", failures)).toBe(
      [
        "An error no handler took ended a process of image dev, and not the image:",
        "ZeroDivide, in process probe, priority 30",
        "  SmallInteger>>/",
        "  [ ] in Game>>play",
        "Halt, in an unnamed process, priority 30, 200 times",
        "195 more on other errors, some of them in the image's PharoDebug.log.",
      ].join("\n"),
    );
    expect(processFailuresText("dev", failures, true)).toMatch(/^In its last run, an error no handler took ended a process of image dev, /);
  });
});
