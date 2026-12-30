import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startImage } from "../../src/launcher/launch.js";
import { vmEndIn } from "../../src/launcher/launchLogs.js";
import type { StartImageResult } from "../../src/launcher/models.js";
import { homeProfile, type Profile } from "../../src/launcher/profile.js";
import { tempHome } from "../support/fakeLauncher.js";
import { childPid, installFakeVm, isAlive, vmPid, writeFakeImage } from "../support/fakeVm.js";
import { stubDownloads } from "../support/fetchStub.js";

// A VM that says what it was given, from where, and what the image's script
// asks: the fake VM, a shell script where one can be the VM.
const echoVm = `#!/bin/sh
echo "cwd=$(pwd -P)"
echo "args=$*"
`;

function setup(
  options: { vm?: false | "fake" | "shell"; version?: string } = {},
): { profile: Profile; staging: () => string; imagePath: string } {
  const home = tempHome();
  const profile = homeProfile(home);
  const directory = path.join(profile.imagesDir, "dev");
  const imagePath = path.join(directory, "dev.image");
  writeFakeImage(imagePath);
  fs.writeFileSync(path.join(directory, "dev.changes"), "");
  if (options.version !== "") {
    fs.writeFileSync(path.join(directory, "pharo.version"), options.version ?? "140");
  }
  const vmDirectory = path.join(profile.vmsDir, "140-x64");
  if (options.vm === "shell") {
    fs.mkdirSync(vmDirectory, { recursive: true });
    fs.writeFileSync(path.join(vmDirectory, "pharo"), echoVm, { mode: 0o755 });
  } else if (options.vm !== false) {
    installFakeVm(vmDirectory);
  }
  let staged = 0;
  return { profile, staging: () => path.join(home, "tmp", `staging-${staged++}`), imagePath };
}

const realSetTimeout = setTimeout;
/** Time that passes for the processes too, whatever clock the test keeps. */
const realTime = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));

/** Grace periods a test waits out in no time. */
const grace = { outputGraceMs: 150, killGraceMs: 150, groupGraceMs: 150 };

describe("a start that waits", () => {
  it("runs the image's VM on it, from its directory, and answers what the VM wrote", async () => {
    const { profile, staging, imagePath } = setup();

    const result = await startImage(
      profile,
      { image: "dev", script: "/x/prepare.st", detached: false, displayMode: "interactive" },
      { staging, timeoutMs: 10_000, ...grace },
    );

    expect(result.ok).toBe(true);
    expect(result.launch).toMatchObject({
      vmId: "140-x64",
      vmDirectory: path.join(profile.vmsDir, "140-x64"),
      vmUpdated: false,
    });
    // Windows may spell a directory by its short name, as its temporary directory often is.
    const cwd = /^cwd=(.*)$/m.exec(result.launch?.output?.stdout ?? "")?.[1];
    expect(fs.realpathSync.native(cwd!)).toBe(fs.realpathSync.native(path.dirname(imagePath)));
    expect(result.launch?.output?.stdout).toContain(`args=${imagePath} eval /x/prepare.st\n`);
  });

  // Node, the fake VM, refuses the option.
  it.runIf(process.platform !== "win32")("starts the VM headless unless its window is asked for", async () => {
    const { profile, staging, imagePath } = setup({ vm: "shell" });

    const result = await startImage(
      profile,
      { image: "dev", script: "/x/prepare.st", detached: false, displayMode: "headless" },
      { staging, timeoutMs: 10_000, ...grace },
    );

    expect(result.launch?.output?.stdout).toContain(`args=--headless ${imagePath} eval /x/prepare.st\n`);
  });

  it("says how the VM ended when it failed, with what it wrote", async () => {
    const { profile, staging } = setup();

    const result = await startImage(
      profile,
      { image: "dev", script: "fail", detached: false, displayMode: "interactive" },
      { staging, timeoutMs: 10_000, ...grace },
    );

    expect(result).toMatchObject({ ok: false, diagnostic: "The VM exited with code 3.", launch: { exitCode: 3 } });
    expect(result.launch?.output?.stderr).toBe("VM Error: it failed\n");
  });

  // The start's clock is moved on only once the VM and its process run, which
  // a busy machine may take seconds to start.
  it.each([
    ["stops a VM that runs past its time, with the process it started, which holds its output", "hang"],
    ["kills a VM that runs past its time and ignores the request to stop, with the process it started", "stubborn"],
  ])("%s", async (_what, script) => {
    const { profile, staging, imagePath } = setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let result: StartImageResult | undefined;
      const starting = startImage(
        profile,
        { image: "dev", script, detached: false, displayMode: "interactive" },
        { staging, timeoutMs: 60_000, ...grace },
      ).then((answer) => (result = answer));
      const deadline = performance.now() + 20_000;
      while (childPid(imagePath) === undefined && performance.now() < deadline) {
        await realTime(20);
      }
      expect(childPid(imagePath)).toBeDefined();
      expect(result).toBeUndefined();

      const child = childPid(imagePath)!;
      await vi.advanceTimersByTimeAsync(60_000);
      // The answer may come while what the VM started still has its time to stop.
      while ((result === undefined || isAlive(child)) && performance.now() < deadline) {
        await realTime(10);
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(isAlive(child)).toBe(false);
      await starting;
      expect(result).toMatchObject({ ok: false, diagnostic: "The VM was stopped after 1 minute." });
      expect(result!.launch?.output?.stdout).toContain("args=");
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it.each([
    ["stops a VM that never reached its script", false, "The VM was stopped after 2 minutes."],
    ["leaves a VM that reached its script all its time", true, "The VM was stopped after 60 minutes."],
  ])("%s", async (_what, reached, diagnostic) => {
    const { profile, staging, imagePath } = setup();
    const file = path.join(path.dirname(imagePath), "reached");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let result: StartImageResult | undefined;
      const starting = startImage(
        profile,
        { image: "dev", script: "hang", detached: false, displayMode: "interactive", reach: { file, withinMs: 2 * 60_000 } },
        { staging, timeoutMs: 60 * 60_000, ...grace },
      ).then((answer) => (result = answer));
      const deadline = performance.now() + 20_000;
      while (childPid(imagePath) === undefined && performance.now() < deadline) {
        await realTime(20);
      }
      const child = childPid(imagePath)!;
      if (reached) {
        fs.writeFileSync(file, "status=reached\n");
      }

      await vi.advanceTimersByTimeAsync(2 * 60_000);
      if (reached) {
        await realTime(100);
        expect(isAlive(child)).toBe(true);
        await vi.advanceTimersByTimeAsync(58 * 60_000);
      }
      while ((result === undefined || isAlive(child)) && performance.now() < deadline) {
        await realTime(10);
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(isAlive(child)).toBe(false);
      await starting;
      expect(result).toMatchObject({ ok: false, diagnostic });
      expect(result!.launch?.neverReached).toBe(reached ? undefined : true);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  // On Windows, the process that Node started ends with the VM, and its output with it.
  it.skipIf(process.platform === "win32")("says how a VM ended by itself when its time runs out while its output is awaited", async () => {
    const { profile, staging, imagePath } = setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let child: number | undefined;
    try {
      let result: StartImageResult | undefined;
      const starting = startImage(
        profile,
        {
          image: "dev",
          script: "hang",
          detached: false,
          displayMode: "interactive",
          reach: { file: path.join(path.dirname(imagePath), "reached"), withinMs: 1_000 },
        },
        { staging, timeoutMs: 60_000, ...grace, outputGraceMs: 5_000 },
      ).then((answer) => (result = answer));
      const deadline = performance.now() + 20_000;
      while ((child = childPid(imagePath)) === undefined && performance.now() < deadline) {
        await realTime(20);
      }

      const vm = vmPid(imagePath)!;
      process.kill(vm, "SIGKILL");
      while (isAlive(vm) && performance.now() < deadline) {
        await realTime(10);
      }
      await realTime(200);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(5_000);
      await starting;
      expect(result).toMatchObject({ ok: false });
      expect(result!.diagnostic).not.toContain("The VM was stopped after");
      expect(result!.launch?.neverReached).toBeUndefined();
    } finally {
      vi.useRealTimers();
      if (child !== undefined && isAlive(child)) {
        process.kill(child, "SIGKILL");
      }
    }
  }, 30_000);
});

describe("a detached start", () => {
  it("answers the VM's pid at once, and writes its output to its logs", async () => {
    const { profile, staging, imagePath } = setup();

    const result = await startImage(
      profile,
      { image: "dev", detached: true, displayMode: "interactive" },
      { staging, timeoutMs: 10_000 },
    );

    expect(result.ok).toBe(true);
    expect(result.launch?.pid).toBeGreaterThan(0);
    const logs = result.launch!.logs!;
    expect(path.dirname(logs.stdout)).toBe(profile.logsDir);
    expect(path.basename(logs.stdout)).toMatch(/-dev-launch\.out\.log$/);
    await vi.waitFor(() => expect(fs.readFileSync(logs.stdout, "utf8")).toContain(`args=${imagePath}`), {
      timeout: 5_000,
      interval: 20,
    });
    // The VM runs from the image's folder, which Windows will not remove
    // while it runs: it ends before the test does.
    const pid = result.launch!.pid!;
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000, interval: 20 });
  });

  it("writes how the VM ended at the end of its error output", async () => {
    const { profile, staging } = setup();
    const started = Date.now();
    const result = await startImage(
      profile,
      { image: "dev", script: "fail", detached: true, displayMode: "interactive" },
      { staging, timeoutMs: 10_000 },
    );
    const { stderr } = result.launch!.logs!;
    await vi.waitFor(() => expect(vmEndIn(fs.readFileSync(stderr, "utf8"))).toBeDefined(), { timeout: 5_000, interval: 20 });
    const text = fs.readFileSync(stderr, "utf8");
    expect(text).toMatch(/^VM Error: it failed\n\n\[PLexus\] \S+ The VM exited with code 3\.\n$/);
    expect(vmEndIn(text)).toMatchObject({ exitCode: 3 });
    expect(vmEndIn(text)!.time).toBeGreaterThanOrEqual(started);
  });

  // The shell script is the VM here.
  it.runIf(process.platform !== "win32")("has a VM that knows how write a bounded crash report, and no other", async () => {
    const { profile, staging, imagePath } = setup({ vm: "shell" });
    const argsOf = async () => {
      const result = await startImage(profile, { image: "dev", detached: true, displayMode: "headless" }, { staging, timeoutMs: 10_000 });
      return vi.waitFor(() => /^args=(.*)$/m.exec(fs.readFileSync(result.launch!.logs!.stdout, "utf8"))![1], { timeout: 5_000, interval: 20 });
    };
    expect(await argsOf()).toBe(`--headless ${imagePath}`);
    const library = path.join(profile.vmsDir, "140-x64", "lib", "libPharoVMCore.so");
    fs.mkdirSync(path.dirname(library));
    fs.writeFileSync(library, "\0logLevel\0");
    expect(await argsOf()).toBe(`--headless ${imagePath}`);
    fs.writeFileSync(library, "\0logLevel\0maxFramesToLog\0");
    expect(await argsOf()).toBe(`--headless --maxFramesToLog=200 ${imagePath}`);
  });
});

describe("a start that cannot run", () => {
  it("names the image the store lacks", async () => {
    const { profile, staging } = setup();

    expect(
      await startImage(profile, { image: "other", detached: true, displayMode: "headless" }, { staging, timeoutMs: 1 }),
    ).toEqual({ ok: false, diagnostic: `There is no image other in ${profile.imagesDir}.` });
  });

  it("says when nothing dates the image", async () => {
    const { profile, staging } = setup({ version: "" });

    const result = await startImage(
      profile,
      { image: "dev", detached: true, displayMode: "headless" },
      { staging, timeoutMs: 1 },
    );

    expect(result.diagnostic).toContain("Cannot tell which VM dev needs");
  });

  it("says why the VM could not be installed", async () => {
    const { profile, staging } = setup({ vm: false });
    stubDownloads({});

    const result = await startImage(
      profile,
      { image: "dev", detached: true, displayMode: "headless" },
      { staging, timeoutMs: 1 },
    );

    expect(result.ok).toBe(false);
    expect(result.diagnostic).toMatch(/^Could not install VM 140-x64: files\.pharo\.org has no VM of Pharo 14\.0 for /);
  });
});
