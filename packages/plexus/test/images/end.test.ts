import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { callSent, imageEnd } from "../../src/images/end.js";
import { launchLogPaths, recordVmEnd } from "../../src/launcher/launchLogs.js";
import { FakeLauncher, tempHome, testContext, writeLauncherImage } from "../support/fakeLauncher.js";

/** Image dev, started at each of `starts`, and what it writes. */
function image(...starts: number[]) {
  const home = tempHome();
  const launcher = new FakeLauncher(home);
  const directory = launcher.imageDir("Lab-dev");
  writeLauncherImage(directory, "Lab-dev");
  const logsDir = path.join(home, "profiles", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const errors = starts.map((time) => {
    const { stderrPath } = launchLogPaths(logsDir, "Lab-dev", time);
    fs.writeFileSync(stderrPath, "");
    return stderrPath;
  });
  const crash = (signal: string) => fs.appendFileSync(path.join(directory, "crash.dmp"), `\n${signal} Thu Dec 24 09:44:05 2026\n\n`);
  return { context: testContext(home, launcher, { scope: "Lab" }), errors, crash };
}

/** The VM's own words on an error it ends on, dated in this machine's local time. */
function vmError(time: Date, message: string): string {
  const [year, ...parts] = [time.getFullYear(), time.getMonth() + 1, time.getDate(), time.getHours(), time.getMinutes(), time.getSeconds()].map((part) =>
    String(part).padStart(2, "0"),
  );
  return `[ERROR] ${year}-${parts.slice(0, 2).join("-")} ${parts.slice(2).join(":")}.000 error (src/debug.c:45):${message}\n`;
}

describe("imageEnd", () => {
  it("gives each crash to the call it ended, and to no other end", async () => {
    const { context, errors, crash } = image(Date.now() - 1_000);
    crash("Illegal instruction");

    const first = callSent(context, "dev");
    crash("Segmentation fault");
    expect((await imageEnd(context, "dev", first)).crash?.cause?.signal).toBe("Segmentation fault");

    const second = callSent(context, "dev");
    crash("Bus error");
    expect((await imageEnd(context, "dev", second)).crash?.cause?.signal).toBe("Bus error");

    const third = callSent(context, "dev");
    recordVmEnd(errors[0], null, "SIGKILL");
    expect(await imageEnd(context, "dev", third)).toEqual({ vm: { signal: "SIGKILL" } });
  });

  it("reads how the VM the call went to ended, and not another start's", async () => {
    const { context, errors } = image(Date.now() - 60_000, Date.now() - 1_000);
    recordVmEnd(errors[0], 7, null);
    const sent = callSent(context, "dev");
    expect(await imageEnd(context, "dev", sent)).toEqual({});
    recordVmEnd(errors[1], 3, null);
    expect(await imageEnd(context, "dev", sent)).toEqual({ vm: { exitCode: 3 } });
    // One that ended before the call was sent did not end during it.
    expect(await imageEnd(context, "dev", { ...sent, time: Date.now() + 1_000 })).toEqual({});
  });

  it("waits a moment for the end to be written by the process that is told of it", async () => {
    const { context, errors } = image(Date.now() - 1_000);
    const sent = callSent(context, "dev");
    setTimeout(() => recordVmEnd(errors[0], 0, null), 120);
    expect(await imageEnd(context, "dev", sent)).toEqual({ vm: { exitCode: 0 } });
  });

  it("reads the error the VM ended on, and none it printed before the call", async () => {
    const { context, errors } = image(Date.now() - 120_000);
    fs.appendFileSync(errors[0], vmError(new Date(Date.now() - 60_000), "an old one"));
    const sent = callSent(context, "dev");
    fs.appendFileSync(errors[0], vmError(new Date(), "no more heap") + vmError(new Date(), "Aborting the execution of the VM"));
    recordVmEnd(errors[0], 3, null);
    expect(await imageEnd(context, "dev", sent)).toEqual({ vmError: "no more heap", vm: { exitCode: 3 } });
  });

  it("knows nothing of an image that wrote nothing, soon", async () => {
    const { context } = image();
    const started = performance.now();
    expect(await imageEnd(context, "dev", callSent(context, "dev"))).toEqual({});
    expect(performance.now() - started).toBeLessThan(400);
  });
});
