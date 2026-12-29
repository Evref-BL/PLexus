import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { localLink } from "../../src/images/localLinks.js";
import { startScript } from "../../src/images/scripts.js";
import { start } from "../../src/images/start.js";
import { recordVmEnd } from "../../src/launcher/launchLogs.js";
import type { Endpoint } from "../../src/types.js";
import {
  failed,
  FakeLauncher,
  launched,
  tempHome,
  testContext,
  writeEndpoint,
  writeLauncherImage,
} from "../support/fakeLauncher.js";

function setup(overrides: Parameters<typeof testContext>[2] = {}) {
  const home = tempHome();
  const launcher = new FakeLauncher(home);
  writeLauncherImage(launcher.imageDir("Scope-dev"), "Scope-dev");
  const dir = launcher.imageDir("Scope-dev");
  const context = testContext(home, launcher, { scope: "Scope", ...overrides });
  const link = localLink(home, dir);
  return {
    /** What its start script is given on Windows: the link to its local directory. */
    linked: link === undefined ? {} : { localLink: link },
    home,
    launcher,
    dir,
    plexus: path.join(dir, "plexus"),
    imagePath: path.join(dir, "Scope-dev.image"),
    context,
  };
}

describe("start", () => {
  it("launches the image with the start script and answers once its server does", async () => {
    const pinged: Endpoint[] = [];
    const { launcher, plexus, context, linked } = setup({
      ping: async (endpoint) => {
        pinged.push(endpoint);
        return true;
      },
    });
    fs.mkdirSync(plexus, { recursive: true });
    fs.writeFileSync(path.join(plexus, "start-status.properties"), "status=failed\rmessage=last time\r");
    fs.writeFileSync(path.join(plexus, "endpoint.properties"), "port=1\r");
    fs.writeFileSync(path.join(plexus, "process-failures.json"), "{}");
    fs.writeFileSync(path.join(plexus, "commits"), "last time\r");

    const started = await start(context, "dev");

    const [vm] = launcher.processes;
    expect(started).toEqual({
      name: "dev",
      pids: [vm.pid],
      endpoint: { url: "http://127.0.0.1:7001/", pid: vm.pid },
      display: "headless",
      seconds: 0,
    });
    expect(pinged).toEqual([started.endpoint]);
    expect(launcher.called("startImage")).toEqual([
      {
        image: "Scope-dev",
        detached: true,
        displayMode: "headless",
        script: path.join(plexus, "start.st"),
        timeoutMs: expect.any(Number),
      },
    ]);
    expect(fs.readFileSync(path.join(plexus, "start.st"), "utf8")).toBe(startScript(linked));
    expect(fs.existsSync(path.join(plexus, "launch.lock"))).toBe(false);
    expect(fs.existsSync(path.join(plexus, "start-status.properties"))).toBe(false);
    expect(fs.existsSync(path.join(plexus, "process-failures.json"))).toBe(false);
    expect(fs.existsSync(path.join(plexus, "commits"))).toBe(false);
  });

  it("writes the start script that switches to OpenTelemetry when telemetry is on", async () => {
    const { plexus, context, linked } = setup({ telemetry: true });
    await start(context, "dev");
    expect(fs.readFileSync(path.join(plexus, "start.st"), "utf8")).toBe(startScript({ telemetry: true, ...linked }));
  });

  it("says whether the server records its calls, as the start script wrote, and why not", async () => {
    const cases: Array<[string[], string | undefined, unknown]> = [
      [["telemetry=on"], undefined, { on: true }],
      [["telemetry=off", "telemetry.reason=switch-failed", "telemetry.detail=Not configured"], undefined, { on: false, reason: "switch-failed", detail: "Not configured" }],
      // No backend in an image whose create said why: that reason says what to do.
      [["telemetry=off", "telemetry.reason=no-backend"], "telemetry=off\ntelemetry.reason=not-asked\n", { on: false, reason: "not-asked" }],
      [["telemetry=off", "telemetry.reason=no-backend"], undefined, { on: false, reason: "no-backend" }],
      [[], "telemetry=on\n", { on: true }],
    ];
    for (const [more, created, telemetry] of cases) {
      const { launcher, plexus, context } = setup({ telemetry: true });
      if (created !== undefined) {
        fs.mkdirSync(plexus, { recursive: true });
        fs.writeFileSync(path.join(plexus, "created.properties"), created);
      }
      launcher.launchAnswer = (input) => {
        const vm = launcher.run(path.join(launcher.imageDir(input.image), `${input.image}.image`), { script: input.script! });
        writeEndpoint(launcher.imageDir(input.image), { port: 7001, pid: vm.pid, more });
        return launched(vm.pid, launcher.home);
      };

      expect((await start(context, "dev")).telemetry, more.join(" ")).toEqual(telemetry);
    }
  });

  it("starts it interactively when asked", async () => {
    const { launcher, context } = setup();
    expect((await start(context, "dev", { display: "interactive" })).display).toBe("interactive");
    expect(launcher.called("startImage")[0]).toMatchObject({ displayMode: "interactive" });
  });

  it("waits while the server does not answer yet", async () => {
    let answers = 0;
    const { context } = setup({ ping: async () => ++answers >= 3 });
    const started = await start(context, "dev");
    expect(answers).toBe(3);
    expect(started.seconds).toBe(0.5);
  });

  it("fails as soon as the image reports a failure, and kills its VM", async () => {
    const { home, launcher, plexus, imagePath, context } = setup();
    launcher.launchAnswer = () => {
      const vm = launcher.run(imagePath);
      fs.writeFileSync(
        path.join(plexus, "start-status.properties"),
        "status=failed\rmessage=Error: MCP is not in the image.\r",
      );
      return launched(vm.pid, home);
    };

    await expect(start(context, "dev")).rejects.toMatchObject({
      code: "start-failed",
      message: expect.stringContaining("Image dev failed to start: Error: MCP is not in the image."),
    });
    expect(launcher.called("killProcess")).toHaveLength(1);
    expect(launcher.processes).toEqual([]);
  });

  it("fails when the VM exits, naming its logs and how to renew a VM that cannot run", async () => {
    const { home, launcher, imagePath, context } = setup({
      ping: async () => {
        launcher.processes = [];
        return false;
      },
    });
    const logs = path.join(home, "profiles", "logs");
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, "launch.err.log"), "allocateHeap: Could not allocate codeZone\nVM Error Fri Nov 13\n");
    launcher.launchAnswer = () => {
      const vm = launcher.run(imagePath);
      writeEndpoint(path.dirname(imagePath), { port: 7001, pid: vm.pid });
      return launched(vm.pid, home);
    };

    const error = (await start(context, "dev").catch((caught: unknown) => caught)) as Error;
    expect(error).toMatchObject({ code: "start-failed" });
    expect(error.message).toContain("Image dev exited during start.");
    expect(error.message).toContain(`VM logs: ${path.join(logs, "launch.out.log")}, ${path.join(logs, "launch.err.log")}`);
    expect(error.message).toContain("Remove /vms/140-x64 and start again");
  });

  it("fails when no VM appears at all, and kills the one the launcher said it started", async () => {
    const { home, launcher, context } = setup();
    // A pid that runs, as the VM's would while the process list shows it on
    // no image; the fake launcher only records the kill.
    launcher.launchAnswer = () => launched(process.pid, home);
    launcher.startedVm = () => ({ runs: () => true, end: async () => {}, killNow: () => {} });

    await expect(start(context, "dev")).rejects.toMatchObject({
      code: "start-failed",
      message: expect.stringContaining("Image dev exited during start."),
    });
    expect(context.clock.now - Date.parse("2026-11-13T12:00:00Z")).toBe(30_000);
    expect(launcher.called("killProcess")).toEqual([{ pid: process.pid }]);
  });

  it("kills nothing when the VM the launcher started is gone", async () => {
    const { home, launcher, context } = setup();
    launcher.launchAnswer = () => launched(2_147_483_646, home);

    await expect(start(context, "dev")).rejects.toMatchObject({ code: "start-failed" });
    expect(launcher.called("killProcess")).toEqual([]);
  });

  describe("a VM that ends before its server answers", () => {
    /** As `setup`, with VMs that end at once as `end` says, but for the one `healthy` numbers from 1. */
    function ending(end: { exitCode: number | null; signal?: string }, more: { healthy?: number; before?: (made: ReturnType<typeof setup>) => void } = {}) {
      const made = setup();
      const { home, launcher, dir, imagePath } = made;
      const errors = path.join(home, "profiles", "logs", "launch.err.log");
      fs.mkdirSync(path.dirname(errors), { recursive: true });
      launcher.launchAnswer = () => {
        if (more.healthy === launcher.called("startImage").length) {
          const vm = launcher.run(imagePath);
          writeEndpoint(dir, { port: 7001, pid: vm.pid });
          return launched(vm.pid, home);
        }
        more.before?.(made);
        fs.writeFileSync(errors, "");
        recordVmEnd(errors, end.exitCode, end.signal ?? null);
        return launched(2_147_483_646, home);
      };
      return made;
    }
    const failure = async (made: ReturnType<typeof setup>, options = {}) => {
      const error = (await start(made.context, "dev", options).catch((caught: unknown) => caught)) as Error;
      expect(error).toMatchObject({ code: "start-failed" });
      return error.message;
    };
    const crash = { exitCode: 0xc0000005 };

    it("is told at once, with how it ended", async () => {
      const made = ending({ exitCode: 1 });
      const startedAt = made.context.now();
      expect(await failure(made)).toMatch(
        /^Image dev exited during start\. Its VM never reached PLexus's start script\. Its VM exited with code 1\.\nVM logs: /,
      );
      expect(made.context.now()).toBe(startedAt);
      expect(made.launcher.called("startImage")).toHaveLength(1);
    });

    it("is told with the error the image quit on", async () => {
      const made = ending(
        { exitCode: 1 },
        {
          before: ({ dir }) => {
            const now = new Date(Date.now() + 1_000);
            const hour = now.getHours();
            const month = now.toLocaleString("en-US", { month: "long" });
            const time = `${hour % 12 || 12}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")} ${hour < 12 ? "am" : "pm"}`;
            fs.writeFileSync(
              path.join(dir, "PharoDebug.log"),
              [
                "THERE_BE_DRAGONS_HERE",
                "KeyNotFound: key #strategy not found in ZnOptions",
                `${now.getDate()} ${month} ${now.getFullYear()} ${time}`,
                "",
                "VM: Win32",
                "Processes and their stacks:",
                "",
              ].join("\n"),
            );
          },
        },
      );
      expect(await failure(made)).toContain("It quit on an error no handler took: KeyNotFound: key #strategy not found in ZnOptions.\n");
    });

    it("is started again when it crashed before the start script, and the answer says how many did", async () => {
      const { launcher, context } = ending(crash, { healthy: 3 });
      const startedAt = context.now();
      expect(await start(context, "dev")).toMatchObject({ pids: [4_000], startedAgain: true, vmCrashes: 2 });
      expect(context.now()).toBe(startedAt);
      expect(launcher.called("killProcess")).toEqual([]);
    });

    it("is started again three times at most", async () => {
      const made = ending(crash);
      const message = await failure(made);
      expect(message).toContain("Its VM ended on the Windows exception 0xC0000005, access violation.");
      expect(message).toContain("\nIts VM crashed 3 times before it reached PLexus's start script, and the image was started again each time.");
      expect(made.launcher.called("startImage")).toHaveLength(4);
    });

    it("is told and not started again on a crash of macOS or Linux", async () => {
      for (const signal of ["SIGSEGV", "SIGBUS", "SIGABRT"]) {
        const made = ending({ exitCode: null, signal });
        expect(await failure(made)).toContain(`Its VM was ended by ${signal}`);
        expect(made.launcher.called("startImage")).toHaveLength(1);
      }
    });

    it("is not started again once the start script ran, when something else ended it, or when the start was given up", async () => {
      const reached = ending(crash, {
        before: ({ plexus }) => fs.writeFileSync(path.join(plexus, "start-status.properties"), "status=reached\r"),
      });
      for (const [made, options] of [
        [reached, {}],
        [ending({ exitCode: null, signal: "SIGKILL" }), {}],
        [ending(crash), { givenUp: () => true }],
      ] as const) {
        const message = await failure(made, options);
        expect(message.includes("never reached")).toBe(made !== reached);
        expect(made.launcher.called("startImage")).toHaveLength(1);
      }
    });
  });

  it("says why a VM it gave up on could not be killed", async () => {
    const { launcher, context } = setup({ ping: async () => false });
    launcher.nextPid = process.pid;
    launcher.killProcess = async (input) => {
      launcher.calls.push({ method: "killProcess", input });
      return failed("kill EPERM");
    };

    const error = (await start(context, "dev", { timeoutMs: 60_000 }).catch((caught: unknown) => caught)) as Error;
    expect(error).toMatchObject({ code: "start-failed" });
    expect(error.message).toContain("Image dev did not answer within 60 s.");
    expect(error.message).toContain(`Killing pid ${process.pid} failed: kill EPERM`);
    expect(launcher.called("killProcess")).toEqual([{ pid: process.pid }]);
  });

  it("gives up after the timeout and kills the VM", async () => {
    const { launcher, context } = setup({ ping: async () => false });

    await expect(start(context, "dev", { timeoutMs: 60_000 })).rejects.toMatchObject({
      code: "start-failed",
      message: expect.stringContaining("Image dev did not answer within 60 s."),
    });
    expect(launcher.processes).toEqual([]);
  });

  describe("a VM that hangs before the start script", () => {
    /** As `setup`, with VMs that never reach the script, but for those `healthy` numbers from 1. */
    function hanging(healthy: number[] = [], reaches = false) {
      const made = setup({ pollMs: 5_000 });
      const { home, launcher, dir, plexus, imagePath } = made;
      made.launcher.launchAnswer = () => {
        const vm = launcher.run(imagePath, { script: path.join(plexus, "start.st") });
        if (healthy.includes(launcher.called("startImage").length)) {
          writeEndpoint(dir, { port: 7001, pid: vm.pid });
        } else if (reaches) {
          fs.writeFileSync(path.join(plexus, "start-status.properties"), "status=reached\r");
        }
        return launched(vm.pid, home);
      };
      return made;
    }

    it("is ended, and the image started once more", async () => {
      const { launcher, context } = hanging([2]);
      const seen: number[] = [];

      const started = await start(context, "dev", { onLaunch: (vm) => seen.push(vm.pid) });

      expect(started).toMatchObject({ pids: [4_001], seconds: 60, startedAgain: true });
      expect(launcher.called("killProcess")).toEqual([{ pid: 4_000 }]);
      expect(launcher.processes.map((vm) => vm.pid)).toEqual([4_001]);
      expect(seen).toEqual([4_000, 4_001]);
    });

    it("is not started a third time, and the failure says that neither reached it", async () => {
      const { launcher, context } = hanging();
      const startedAt = context.now();

      const error = (await start(context, "dev").catch((caught: unknown) => caught)) as Error;

      expect(error).toMatchObject({ code: "start-failed" });
      expect(error.message).toContain("Image dev did not answer within 300 s. Its VM never reached PLexus's start script.\nVM logs: ");
      expect(error.message).toContain("Its first VM hung before it reached PLexus's start script: it was ended, and the image started once more.");
      expect(context.now() - startedAt).toBe(300_000);
      expect(launcher.called("startImage")).toHaveLength(2);
      expect(launcher.processes).toEqual([]);
    });

    it("is waited for when it reached the script, has a window, or leaves too little time for another", async () => {
      for (const [made, options] of [
        [hanging([], true), {}],
        [hanging(), { display: "interactive" }],
        [hanging(), { timeoutMs: 119_000 }],
      ] as const) {
        await expect(start(made.context, "dev", options)).rejects.toMatchObject({ code: "start-failed" });
        expect(made.launcher.called("startImage")).toHaveLength(1);
      }
    });

    it("has no other started beside it when it cannot be ended", async () => {
      const { launcher, context } = hanging([2]);
      launcher.nextPid = process.pid;
      launcher.killProcess = async () => failed("kill EPERM");

      await expect(start(context, "dev")).rejects.toMatchObject({
        message: expect.stringMatching(/did not answer within 60 s\. .*\n.*\nKilling pid \d+ failed: kill EPERM/),
      });
      expect(launcher.called("startImage")).toHaveLength(1);
    });
  });

  it("says what the launcher said when it could not launch", async () => {
    const { launcher, context } = setup();
    launcher.launchAnswer = () => failed("Profile-scoped image launch could not find image file.");

    await expect(start(context, "dev")).rejects.toMatchObject({
      code: "start-failed",
      message: "Profile-scoped image launch could not find image file.",
    });
  });

  it("answers an image whose server already answers as it is, and launches nothing", async () => {
    const { launcher, dir, imagePath, context } = setup();
    const vm = launcher.run(imagePath, { headless: false });
    writeEndpoint(dir, { port: 7001, pid: vm.pid, more: ["telemetry=on"] });

    expect(await start(context, "dev")).toEqual({
      name: "dev",
      pids: [vm.pid],
      endpoint: { url: "http://127.0.0.1:7001/", pid: vm.pid },
      display: "interactive",
      seconds: 0,
      telemetry: { on: true },
      alreadyRunning: true,
    });
    expect(launcher.called("startImage")).toEqual([]);
  });

  it("refuses options it cannot start with, before anything runs", async () => {
    const { launcher, context } = setup();
    await expect(start(context, "dev", { display: "fullscreen" as "headless" })).rejects.toMatchObject({
      code: "invalid-arguments",
    });
    await expect(start(context, "dev", { timeoutMs: -1 })).rejects.toMatchObject({ code: "invalid-arguments" });
    expect(launcher.called("startImage")).toEqual([]);
  });

  it("says a running image it launched is starting while its server has not answered", async () => {
    const { launcher, plexus, imagePath, context } = setup();
    const vm = launcher.run(imagePath, { script: path.join(plexus, "start.st") });

    await expect(start(context, "dev")).rejects.toMatchObject({
      code: "starting",
      message: `Image dev is starting as pid ${vm.pid}: its MCP server does not answer yet. Call it again once image_list shows it running.`,
      details: { pids: [vm.pid] },
    });
    expect(launcher.called("startImage")).toEqual([]);
  });

  it("says what a stop would do to a VM it did not start, without ordering it", async () => {
    const { launcher, imagePath, context } = setup();
    const vm = launcher.run(imagePath);

    await expect(start(context, "dev")).rejects.toMatchObject({
      code: "no-endpoint",
      message: `Image dev runs as pid ${vm.pid} but takes no calls: not started by this PLexus. image_stop kills that VM without saving; image_start then starts it as it was last saved.`,
      details: { pids: [vm.pid] },
    });
    expect(launcher.called("startImage")).toEqual([]);
  });

  it("refuses once its time is up while another start holds the launch lock", async () => {
    const { launcher, plexus, context } = setup();
    fs.mkdirSync(plexus, { recursive: true });
    fs.writeFileSync(
      path.join(plexus, "launch.lock"),
      JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString() }),
    );

    const startedAt = context.now();
    await expect(start(context, "dev")).rejects.toMatchObject({
      code: "being-started",
      message: `Image dev is being started by process ${process.pid}, which took longer than this start may. image_list shows when it runs.`,
      details: { pid: process.pid },
    });
    expect(context.now() - startedAt).toBeGreaterThanOrEqual(300_000);
    expect(launcher.called("startImage")).toEqual([]);
    expect(fs.existsSync(path.join(plexus, "launch.lock"))).toBe(true);
  });

  it("takes over a lock whose holder died or has run out of time", async () => {
    for (const lock of [
      { pid: 2_147_483_646, at: "2026-11-13T12:00:00Z" },
      { pid: process.pid, at: "2026-11-13T11:00:00Z" },
      "never written",
    ]) {
      const { plexus, context } = setup();
      fs.mkdirSync(plexus, { recursive: true });
      const file = path.join(plexus, "launch.lock");
      fs.writeFileSync(file, typeof lock === "string" ? lock : JSON.stringify(lock));
      const minuteAgo = new Date(context.now() - 60_000);
      fs.utimesSync(file, minuteAgo, minuteAgo);

      await expect(start(context, "dev")).resolves.toMatchObject({ name: "dev" });
      expect(fs.readdirSync(plexus).filter((entry) => entry.startsWith("launch.lock"))).toEqual([]);
    }
  });

  it("takes a lock it cannot read yet for one its creator is still writing", async () => {
    const { launcher, plexus, context } = setup();
    fs.mkdirSync(plexus, { recursive: true });
    fs.writeFileSync(path.join(plexus, "launch.lock"), "");
    const now = new Date(context.now());
    fs.utimesSync(path.join(plexus, "launch.lock"), now, now);

    const refused = await start(context, "dev", { timeoutMs: 5_000 }).catch((caught: unknown) => caught);
    expect(refused).toMatchObject({ code: "being-started" });
    expect((refused as { details?: unknown }).details).toBeUndefined();
    expect(launcher.called("startImage")).toEqual([]);

    // Never written, it is taken over once its creator has had time to write it.
    await expect(start(context, "dev")).resolves.toMatchObject({ name: "dev" });
  });

  it("waits for another start, and answers the image it left running", async () => {
    const { launcher, plexus, imagePath, context } = setup();
    fs.mkdirSync(plexus, { recursive: true });
    const lock = path.join(plexus, "launch.lock");
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString() }));
    const sleep = context.sleep;
    context.sleep = async (ms) => {
      if (fs.existsSync(lock)) {
        const vm = launcher.run(imagePath, { script: path.join(plexus, "start.st") });
        writeEndpoint(path.dirname(imagePath), { port: 7001, pid: vm.pid });
        fs.rmSync(lock);
      }
      await sleep(ms);
    };

    await expect(start(context, "dev")).resolves.toMatchObject({ name: "dev", alreadyRunning: true });
    expect(launcher.called("startImage")).toEqual([]);
  });

  it("starts no other image made under the name while it waited, or since the one it is told to start", async () => {
    const { launcher, plexus, imagePath, context } = setup();
    const created = path.join(plexus, "created.properties");
    const lock = path.join(plexus, "launch.lock");
    fs.mkdirSync(plexus, { recursive: true });
    fs.writeFileSync(created, "created=before\n");
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString() }));
    context.sleep = async () => {
      fs.rmSync(path.dirname(imagePath), { recursive: true });
      writeLauncherImage(path.dirname(imagePath), "dev");
      fs.mkdirSync(plexus, { recursive: true });
      fs.writeFileSync(created, "created=since\n");
    };

    await expect(start(context, "dev")).rejects.toMatchObject({ code: "no-such-image" });
    await expect(start(context, "dev", { imageIdentity: "another" })).rejects.toMatchObject({ code: "no-such-image" });
    expect(launcher.called("startImage")).toEqual([]);
    // And leaves it free to start.
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("looks for a VM on the image only once it holds the launch lock", async () => {
    const { launcher, plexus, context } = setup();
    const locked: boolean[] = [];
    const listProcesses = launcher.listProcesses.bind(launcher);
    launcher.listProcesses = async () => {
      locked.push(fs.existsSync(path.join(plexus, "launch.lock")));
      return listProcesses();
    };

    await start(context, "dev");
    expect(locked[0]).toBe(true);
  });

  it("refuses an image that is not there, or still being created", async () => {
    const { launcher, plexus, context } = setup();
    await expect(start(context, "other")).rejects.toMatchObject({
      code: "no-such-image",
      message: "There is no image other. image_list names the images there are; image_create makes one.",
    });

    fs.mkdirSync(plexus, { recursive: true });
    fs.writeFileSync(
      path.join(plexus, "building"),
      JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString() }),
    );
    await expect(start(context, "dev")).rejects.toMatchObject({
      code: "building",
      message: `Image dev is still being created by process ${process.pid}; image_list shows it as creating until it is done.`,
      details: { pid: process.pid },
    });
    expect(launcher.calls).toEqual([]);
  });

  it("refuses an image whose create ended before it was done, saying to delete it", async () => {
    const { plexus, context } = setup();
    fs.mkdirSync(plexus, { recursive: true });
    fs.writeFileSync(
      path.join(plexus, "building"),
      JSON.stringify({ pid: 2_147_483_646, at: new Date(context.now()).toISOString() }),
    );

    await expect(start(context, "dev")).rejects.toMatchObject({
      code: "building",
      message: "Image dev was never finished: the create that made it ended before it was done. Delete it with image_delete and create it again with image_create.",
    });
  });
});
