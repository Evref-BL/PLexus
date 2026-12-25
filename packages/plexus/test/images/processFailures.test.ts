import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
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
  it("gives what the image wrote once, and leaves no file", () => {
    const { context, plexus, write } = setup();
    expect(takeProcessFailures(context, "dev")).toBeUndefined();
    write(JSON.stringify({ failures: [failure], others: 2 }));
    expect(takeProcessFailures(context, "dev")).toEqual({ failures: [failure], others: 2 });
    expect(takeProcessFailures(context, "dev")).toBeUndefined();
    expect(fs.readdirSync(plexus)).toEqual([]);
  });

  it("gives nothing of a file it cannot read, and does not meet it again", () => {
    const { context, plexus, write } = setup();
    for (const text of ["", "{", "null", "[]", '{"failures":[{"error":1}]}']) {
      write(text);
      expect(takeProcessFailures(context, "dev"), text).toBeUndefined();
      expect(fs.readdirSync(plexus), text).toEqual([]);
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
  });
});
