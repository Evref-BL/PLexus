import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { storeRoot, tmpRoot } from "../../src/home.js";
import { imagesContext } from "../../src/images/context.js";
import { deleteImage } from "../../src/images/delete.js";
import { list } from "../../src/images/list.js";
import { buildPrefix } from "../../src/images/names.js";
import { start } from "../../src/images/start.js";
import { stop } from "../../src/images/stop.js";
import { imageFiles, imageIdentity, ownerOf, removeDirectory } from "../../src/images/store.js";
import type { ImageToolResult, LaunchedVm } from "../../src/types.js";
import {
  failed,
  FakeLauncher,
  tempHome,
  testContext,
  writeEndpoint,
  writeLauncherImage,
} from "../support/fakeLauncher.js";

function setup() {
  const home = tempHome();
  const launcher = new FakeLauncher(home);
  const dir = launcher.imageDir("dev");
  writeLauncherImage(dir, "dev");
  return { home, launcher, dir, imagePath: path.join(dir, "dev.image"), context: testContext(home, launcher) };
}

describe("stop", () => {
  it("is done when nothing runs the image", async () => {
    const { launcher, context } = setup();
    expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [] });
    expect(launcher.called("killProcess")).toEqual([]);
  });

  it("kills every VM on the image file, and only those", async () => {
    const { launcher, dir, imagePath, context } = setup();
    const first = launcher.run(imagePath);
    const second = launcher.run(imagePath, { headless: false });
    writeLauncherImage(launcher.imageDir("plugin-dev"), "plugin-dev");
    const bystander = launcher.run(path.join(launcher.imageDir("plugin-dev"), "plugin-dev.image"));
    writeEndpoint(dir, { port: 7001, pid: first.pid });

    expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [first.pid, second.pid] });
    expect(launcher.called("killProcess")).toEqual([{ pid: first.pid, imagePath }, { pid: second.pid, imagePath }]);
    expect(launcher.processes).toEqual([bystander]);
    expect(fs.existsSync(path.join(dir, "plexus", "endpoint.properties"))).toBe(false);
  });

  describe("of an image whose process failed after the last call", () => {
    const processFailures = { failures: [{ error: "ZeroDivide", process: "probe", priority: 40, frames: [], times: 1 }], others: 0 };

    function failing(created?: string) {
      const made = setup();
      const plexus = path.join(made.dir, "plexus");
      fs.mkdirSync(plexus, { recursive: true });
      fs.writeFileSync(path.join(plexus, "process-failures.json"), JSON.stringify({
          run: "first",
          failures: processFailures.failures.map((each) => ({ ...each, id: "1" })),
          others: 0,
        }));
      if (created !== undefined) {
        fs.writeFileSync(path.join(plexus, "created.properties"), created);
      }
      return made;
    }

    it("gives the failure once", async () => {
      const { launcher, imagePath, context } = failing();
      const vm = launcher.run(imagePath);
      expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [vm.pid], processFailures });
      expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [] });
    });

    it("gives it when it deletes the image", async () => {
      const { dir, context } = failing("disposable=true\n");
      expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [], deleted: true, processFailures });
      expect(fs.existsSync(dir)).toBe(false);
    });

    it("leaves it to the next start when the image ended by itself", async () => {
      const { context } = failing();
      expect(await start(context, "dev")).toMatchObject({ name: "dev", processFailures });
    });
  });

  describe("while another program holds the endpoint file, as Windows lets it", () => {
    /** Stops a running image whose endpoint file cannot be removed the first `times` times. */
    async function stopHeld(times: number) {
      const { launcher, dir, imagePath, context } = setup();
      const vm = launcher.run(imagePath);
      writeEndpoint(dir, { port: 7001, pid: vm.pid });
      const endpoint = path.join(dir, "plexus", "endpoint.properties");
      const remove = fs.rmSync.bind(fs);
      let tries = 0;
      const spy = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
        if (String(target) === endpoint && ++tries <= times) {
          throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${endpoint}'`), { code: "EBUSY" });
        }
        remove(target, options);
      });
      try {
        expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [vm.pid] });
      } finally {
        spy.mockRestore();
      }
      return { context, launcher, endpoint };
    }

    it("tries again", async () => {
      const { endpoint } = await stopHeld(2);
      expect(fs.existsSync(endpoint)).toBe(false);
    });

    it("answers that the image stopped, and leaves the file to the next start", async () => {
      const { context, launcher, endpoint } = await stopHeld(Infinity);
      expect(launcher.processes).toEqual([]);
      expect(fs.existsSync(endpoint)).toBe(true);
      expect((await list(context)).map((row) => row.state)).toEqual(["stopped"]);
      expect(await start(context, "dev")).not.toHaveProperty("alreadyRunning");
    });
  });

  it("names the VMs a kill did not end", async () => {
    const { launcher, imagePath, context } = setup();
    const vm = launcher.run(imagePath);
    launcher.immortal.add(vm.pid);

    await expect(stop(context, "dev")).rejects.toMatchObject({
      code: "stop-failed",
      message: `Image dev still runs as pid ${vm.pid} after being killed.`,
      details: { pids: [vm.pid] },
    });
    expect(context.clock.now - Date.parse("2026-11-13T12:00:00Z")).toBe(10_000);
  });

  it("says at once why the launcher would not kill a VM", async () => {
    const { launcher, imagePath, context } = setup();
    launcher.nextPid = process.pid;
    launcher.run(imagePath);
    launcher.killProcess = async (input) => {
      launcher.calls.push({ method: "killProcess", input });
      return failed("kill EPERM");
    };

    await expect(stop(context, "dev")).rejects.toMatchObject({
      code: "stop-failed",
      message: `Image dev still runs as pid ${process.pid}.\nKilling pid ${process.pid} failed: kill EPERM`,
      details: { pids: [process.pid] },
    });
    expect(context.clock.now - Date.parse("2026-11-13T12:00:00Z")).toBe(0);
  });

  it("takes a kill that failed on a VM gone meanwhile for one that worked", async () => {
    const { launcher, imagePath, context } = setup();
    launcher.nextPid = 2_147_483_646;
    const vm = launcher.run(imagePath);
    launcher.killProcess = async () => {
      launcher.processes = [];
      return failed(`No matching Pharo process found for ${vm.pid}`);
    };

    expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [vm.pid] });
  });

  it("deletes a disposable image once its VMs are gone, and one that does not run", async () => {
    const { launcher, dir, imagePath, context } = setup();
    fs.mkdirSync(path.join(dir, "plexus"), { recursive: true });
    fs.writeFileSync(path.join(dir, "plexus", "created.properties"), "disposable=true\n");
    const vm = launcher.run(imagePath);

    expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [vm.pid], deleted: true });
    expect(fs.existsSync(dir)).toBe(false);

    const stopped = launcher.imageDir("idle");
    writeLauncherImage(stopped, "idle");
    fs.mkdirSync(path.join(stopped, "plexus"), { recursive: true });
    fs.writeFileSync(path.join(stopped, "plexus", "created.properties"), "disposable=true\n");
    expect(await stop(context, "idle")).toEqual({ name: "idle", killed: [], deleted: true });
    expect(fs.existsSync(stopped)).toBe(false);
  });

  describe("of the VM a start launched", () => {
    /** A disposable image started, and what its start told of its VM. */
    async function started() {
      const made = setup();
      const disposable = () => {
        fs.mkdirSync(path.join(made.dir, "plexus"), { recursive: true });
        fs.writeFileSync(path.join(made.dir, "plexus", "created.properties"), `disposable=true\ncreated=${Math.random()}\n`);
      };
      disposable();
      let launched: LaunchedVm | undefined;
      await start(made.context, "dev", { onLaunch: (vm) => (launched = vm) });
      return { ...made, disposable, launched: launched! };
    }

    it("ends it without a look at the process list, then deletes the image", async () => {
      const { launcher, dir, context, launched } = await started();
      expect(launched.disposable).toBe(true);
      launcher.calls.length = 0;

      expect(await stop(context, "dev", { launched })).toEqual({ name: "dev", killed: [launched.pid], deleted: true });
      expect(launcher.calls.map(({ method }) => method).slice(0, 2)).toEqual(["killProcess", "listProcesses"]);
      expect(fs.existsSync(dir)).toBe(false);
    });

    it("leaves an image another made under the name since, also while it looks", async () => {
      const { launcher, dir, imagePath, context, disposable, launched } = await started();
      const replace = () => {
        fs.rmSync(dir, { recursive: true });
        writeLauncherImage(dir, "dev");
        disposable();
      };
      const listProcesses = launcher.listProcesses.bind(launcher);
      launcher.listProcesses = async () => {
        const answer = await listProcesses();
        replace();
        return answer;
      };
      await expect(stop(context, "dev", { launched })).rejects.toMatchObject({ code: "no-such-image" });
      expect(fs.existsSync(imagePath)).toBe(true);

      launcher.listProcesses = listProcesses;
      const theirs = launcher.run(imagePath);
      await expect(stop(context, "dev", { launched })).rejects.toMatchObject({ code: "no-such-image" });
      expect(launcher.processes).toEqual([theirs]);
      expect(fs.existsSync(imagePath)).toBe(true);
    });

    it("holds off the start of another while it looks, which would run an image it then deletes", async () => {
      const { launcher, dir, context, launched } = await started();
      const listProcesses = launcher.listProcesses.bind(launcher);
      let theirs: Promise<unknown> | undefined;
      launcher.listProcesses = async () => {
        launcher.listProcesses = listProcesses;
        const answer = await listProcesses();
        // It starts on what the list no longer says, and has all the time to answer.
        const waiting = testContext(context.home, launcher, { sleep: () => new Promise((resolve) => setTimeout(resolve, 5)) });
        theirs = start(waiting, "dev").catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 50));
        return answer;
      };

      expect(await stop(context, "dev", { launched })).toMatchObject({ deleted: true });
      expect(await theirs).toMatchObject({ code: "no-such-image" });
      expect(launcher.processes).toEqual([]);
      expect(fs.existsSync(dir)).toBe(false);
    });

    it("tries again once another process that saw its VM lets go of the image, for a second at most", async () => {
      const { dir, context, launched } = await started();
      const lock = path.join(dir, "plexus", "launch.lock");
      const theirHold = JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString() });
      fs.writeFileSync(lock, theirHold);
      const heldFrom = context.now();
      await expect(stop(context, "dev", { launched })).rejects.toMatchObject({ code: "being-started" });
      expect(context.now() - heldFrom).toBe(1_000);

      const sleep = context.sleep;
      context.sleep = async (ms) => {
        fs.rmSync(lock, { force: true });
        await sleep(ms);
      };
      expect(await stop(context, "dev", { launched })).toMatchObject({ deleted: true });
      expect(fs.existsSync(dir)).toBe(false);
    });

    it("leaves an image whose hold another took over while it looked", async () => {
      const { launcher, dir, imagePath, context, launched } = await started();
      const lock = path.join(dir, "plexus", "launch.lock");
      const listProcesses = launcher.listProcesses.bind(launcher);
      const theirHold = JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString(), another: true });
      launcher.listProcesses = async () => {
        const answer = await listProcesses();
        fs.rmSync(lock);
        fs.writeFileSync(lock, theirHold);
        return answer;
      };

      await expect(stop(context, "dev", { launched })).rejects.toMatchObject({ code: "being-started" });
      expect(fs.existsSync(imagePath)).toBe(true);
      expect(fs.readFileSync(lock, "utf8")).toBe(theirHold);
    });

    it("leaves the image to another VM that runs it since", async () => {
      const { launcher, dir, imagePath, context, launched } = await started();
      launched.killNow();
      const theirs = launcher.run(imagePath);

      await expect(stop(context, "dev", { launched })).rejects.toMatchObject({ code: "image-running" });
      expect(launcher.processes).toEqual([theirs]);
      expect(fs.existsSync(imagePath)).toBe(true);
      // And lets go of it.
      writeEndpoint(dir, { port: 7001, pid: theirs.pid });
      expect(await start(context, "dev")).toMatchObject({ alreadyRunning: true });
    });
  });

  it("leaves an image another made under the name while it looked, or while the one it stops quit", async () => {
    for (const quits of [false, true]) {
      const { launcher, dir, imagePath, context } = setup();
      const created = path.join(dir, "plexus", "created.properties");
      fs.mkdirSync(path.dirname(created), { recursive: true });
      fs.writeFileSync(created, "disposable=true\ncreated=before\n");
      const vm = launcher.run(imagePath);
      writeEndpoint(dir, { port: 7001, pid: vm.pid });
      let theirs: { pid: number } | undefined;
      const replace = () => {
        fs.rmSync(dir, { recursive: true });
        writeLauncherImage(dir, "dev");
        launcher.processes = [];
        theirs = launcher.run(imagePath);
        writeEndpoint(dir, { port: 7002, pid: theirs.pid });
        fs.writeFileSync(created, "created=since\n");
      };
      if (quits) {
        context.callTool = async () => {
          replace();
          return { content: [] };
        };
      } else {
        const listProcesses = launcher.listProcesses.bind(launcher);
        launcher.listProcesses = async () => {
          if (theirs === undefined) replace();
          return listProcesses();
        };
      }

      await expect(stop(context, "dev"), String(quits)).rejects.toMatchObject({ code: "no-such-image" });
      expect(launcher.processes, String(quits)).toEqual([theirs]);
      expect(launcher.called("killProcess")).toEqual([]);
      expect(fs.readFileSync(path.join(dir, "plexus", "endpoint.properties"), "utf8")).toContain("port=7002");
    }
  });

  it("refuses to save a disposable image, and leaves it as it was", async () => {
    const { launcher, dir, imagePath, context } = setup();
    fs.mkdirSync(path.join(dir, "plexus"), { recursive: true });
    fs.writeFileSync(path.join(dir, "plexus", "created.properties"), "disposable=true\n");
    const vm = launcher.run(imagePath);

    await expect(stop(context, "dev", { save: true })).rejects.toMatchObject({
      code: "invalid-arguments",
      message:
        "Image dev is disposable, so a stop deletes it and a save would keep nothing; it was left as it was. To keep what it holds, save it with its save tool, then copy it: image_create with from: \"dev\". image_stop without save stops and deletes it.",
    });
    expect(launcher.processes).toEqual([vm]);
    expect(fs.existsSync(imagePath)).toBe(true);
  });

  it("refuses an image that is not there", async () => {
    const { context } = setup();
    await expect(stop(context, "other")).rejects.toMatchObject({
      code: "no-such-image",
      message: "There is no image other. image_list names the images there are; image_create makes one.",
    });
  });
});

/** An error as callTool rejects with: its message, and its kind with what that carries. */
function forwardFailure(message: string, kind: Record<string, unknown>): Error {
  return Object.assign(new Error(message), kind);
}

/** Moves the image file's modification time on, as a save writes the file. */
function writeImageFile(imagePath: string): void {
  const later = new Date(fs.statSync(imagePath).mtimeMs + 60_000);
  fs.utimesSync(imagePath, later, later);
}

const saveCode = { code: "Smalltalk snapshot: true andQuit: true" };
const killsInstead = "image_stop without save kills it, and image_start then starts it as it was last saved.";

/** What an image whose MCP server predates the save tool answers a call to it. */
const noSaveTool = {
  isError: true,
  content: [{ type: "text", text: "No MCP tool named save. Use tool_search to find one." }],
};

/** What the save tool answers once it has written the image file. */
const savedAnswer = { content: [{ type: "text", text: "Saved the image in 812 ms." }] };

/** How a stop calls the save tool. */
const saveCall = { name: "save", args: {}, options: { minimumMs: 60_000 } };

/**
 * An image a start of this PLexus runs, answering at its endpoint, and the
 * calls a stop makes to it. Its MCP server has no save tool unless `saves`
 * gives it one.
 */
function runningSetup() {
  const fixture = setup();
  const vm = fixture.launcher.run(fixture.imagePath);
  writeEndpoint(fixture.dir, { port: 7001, pid: vm.pid });
  const calls: Array<{ endpoint: unknown; name: string; args: unknown; options: unknown }> = [];
  fixture.context.listTools = async () => [{ name: "class_search" }, { name: "evaluate" }];
  const exit = () => {
    fixture.launcher.processes = fixture.launcher.processes.filter((each) => each.pid !== vm.pid);
  };
  let save = async (): Promise<ImageToolResult> => noSaveTool;
  let evaluate = async (): Promise<ImageToolResult> => {
    throw forwardFailure("socket hang up", { kind: "closed" });
  };
  fixture.context.callTool = async (endpoint, name, args, options) => {
    calls.push({ endpoint, name, args, options });
    return name === "save" ? save() : evaluate();
  };
  // An evaluation takes `takesMs` on the clock, then fails as `failure` says:
  // by default, the connection a quitting VM closes.
  const answer = (quit: { writes?: boolean; exits?: boolean; takesMs?: number; failure?: Error }) => {
    evaluate = async () => {
      fixture.context.clock.now += quit.takesMs ?? 0;
      if (quit.writes) {
        writeImageFile(fixture.imagePath);
      }
      if (quit.exits) {
        exit();
      }
      throw quit.failure ?? forwardFailure("socket hang up", { kind: "closed" });
    };
  };
  // The image has the save tool, which takes `takesMs` on the clock, then
  // answers `result` or fails with it: by default, it writes the image file
  // and says it saved.
  const saves = (saved: { result?: ImageToolResult | Error; writes?: boolean; exits?: boolean; takesMs?: number } = {}) => {
    save = async () => {
      fixture.context.clock.now += saved.takesMs ?? 0;
      if (saved.writes ?? saved.result === undefined) {
        writeImageFile(fixture.imagePath);
      }
      if (saved.exits) {
        exit();
      }
      if (saved.result instanceof Error) {
        throw saved.result;
      }
      return saved.result ?? savedAnswer;
    };
  };
  return { ...fixture, vm, calls, answer, saves, endpointFile: path.join(fixture.dir, "plexus", "endpoint.properties") };
}

const quitCode = { code: "Smalltalk snapshot: false andQuit: true" };

describe("stop without save", () => {
  it("has the image quit, and kills nothing once it has gone", async () => {
    const { launcher, vm, calls, answer, endpointFile, context } = runningSetup();
    answer({ exits: true });

    expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [], quit: true });
    expect(calls).toEqual([
      {
        endpoint: { url: "http://127.0.0.1:7001/", pid: vm.pid },
        name: "evaluate",
        args: quitCode,
        options: { minimumMs: 2_000, endsImage: true },
      },
    ]);
    expect(launcher.called("killProcess")).toEqual([]);
    expect(fs.existsSync(endpointFile)).toBe(false);
  });

  it("waits for a VM that took the quit, and kills the one beside it", async () => {
    const { launcher, vm, answer, context } = runningSetup();
    const beside = launcher.run(path.join(launcher.imageDir("dev"), "dev.image"), { headless: false });
    answer({ failure: forwardFailure("timed out", { kind: "timeout" }) });
    let polls = 0;
    const sleep = context.sleep;
    context.sleep = async (ms) => {
      await sleep(ms);
      if (++polls === 2) {
        launcher.processes = launcher.processes.filter((each) => each.pid !== vm.pid);
      }
    };

    expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [beside.pid], quit: true });
    expect(launcher.called("killProcess")).toEqual([{ pid: beside.pid, imagePath: beside.imagePath }]);
  });

  it("leaves a VM that another process started on the image since, and its endpoint", async () => {
    const stops: Array<[string, (fixture: ReturnType<typeof runningSetup>) => void, { save: true } | undefined]> = [
      ["quits", () => undefined, undefined],
      ["saves", ({ saves }) => saves(), { save: true }],
      ["saves and quits", () => undefined, { save: true }],
    ];
    for (const [how, prepare, options] of stops) {
      const fixture = runningSetup();
      const { launcher, context, dir, imagePath, endpointFile } = fixture;
      prepare(fixture);
      let theirs: { pid: number } | undefined;
      const callTool = context.callTool;
      context.callTool = async (endpoint, name, args, options) => {
        if (name === "evaluate") {
          if (how === "saves and quits") {
            writeImageFile(imagePath);
          }
          launcher.processes = [];
          theirs = launcher.run(imagePath);
          fs.rmSync(endpointFile);
          writeEndpoint(dir, { port: 7002, pid: theirs.pid });
          fs.utimesSync(endpointFile, new Date(), new Date(Date.now() + 5_000));
        }
        return callTool(endpoint, name, args, options);
      };

      expect(await stop(context, "dev", options), how).toMatchObject({ name: "dev", killed: [] });
      expect(launcher.processes, how).toEqual([theirs]);
      expect(launcher.called("killProcess"), how).toEqual([]);
      expect(fs.readFileSync(endpointFile, "utf8"), how).toContain("port=7002");
    }
  });

  it("does not ask an image started again since to quit, once it saved", async () => {
    const { launcher, dir, imagePath, context, calls, endpointFile } = runningSetup();
    let theirs: { pid: number } | undefined;
    context.callTool = async (endpoint, name, args, options) => {
      calls.push({ endpoint, name, args, options });
      writeImageFile(imagePath);
      launcher.processes = [];
      theirs = launcher.run(imagePath);
      // As on Windows, where an image cannot tell its pid.
      writeEndpoint(dir, { port: 7002 });
      fs.utimesSync(endpointFile, new Date(), new Date(Date.now() + 5_000));
      return savedAnswer;
    };

    expect(await stop(context, "dev", { save: true })).toMatchObject({ saved: true });
    expect(calls.map((call) => call.name)).toEqual(["save"]);
    expect(launcher.processes).toEqual([theirs]);
    expect(fs.existsSync(endpointFile)).toBe(true);
  });

  it("leaves an image another made under the name while the one it stops saved", async () => {
    for (const tool of [true, false]) {
      const { launcher, dir, imagePath, context } = runningSetup();
      let theirs: { pid: number } | undefined;
      context.callTool = async (_endpoint, name) => {
        if (name === "save" && !tool) {
          return noSaveTool;
        }
        fs.rmSync(dir, { recursive: true });
        writeLauncherImage(dir, "dev");
        launcher.processes = [];
        theirs = launcher.run(imagePath);
        writeEndpoint(dir, { port: 7002, pid: theirs.pid });
        fs.writeFileSync(path.join(dir, "plexus", "created.properties"), "created=since\n");
        throw forwardFailure("socket hang up", { kind: "closed" });
      };

      await expect(stop(context, "dev", { save: true }), String(tool)).rejects.toMatchObject({ code: "no-such-image" });
      expect(launcher.processes, String(tool)).toEqual([theirs]);
      expect(launcher.called("killProcess")).toEqual([]);
      expect(fs.readFileSync(path.join(dir, "plexus", "endpoint.properties"), "utf8")).toContain("port=7002");
    }
  });

  it("deletes the image once stopped when asked to, and not one another made under the name since", async () => {
    const { launcher, dir, imagePath, context } = setup();
    const vm = launcher.run(imagePath);
    expect(await stop(context, "dev", { delete: true })).toEqual({ name: "dev", killed: [vm.pid], deleted: true });
    expect(fs.existsSync(dir)).toBe(false);

    writeLauncherImage(dir, "dev");
    launcher.run(imagePath);
    const killProcess = launcher.killProcess.bind(launcher);
    launcher.killProcess = async (input) => {
      const killed = await killProcess(input);
      fs.rmSync(dir, { recursive: true });
      writeLauncherImage(dir, "dev");
      fs.mkdirSync(path.join(dir, "plexus"));
      fs.writeFileSync(path.join(dir, "plexus", "created.properties"), "created=since\n");
      return killed;
    };
    await expect(stop(context, "dev", { delete: true })).rejects.toMatchObject({ code: "no-such-image" });
    expect(fs.existsSync(imagePath)).toBe(true);
  });

  it("kills a VM that took the quit but did not go in time", async () => {
    const { launcher, vm, answer, context } = runningSetup();
    answer({});

    expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [vm.pid] });
    expect(context.clock.now - Date.parse("2026-11-13T12:00:00Z")).toBe(3_000);
    expect(launcher.called("killProcess")).toEqual([{ pid: vm.pid, imagePath: vm.imagePath }]);
  });

  it("kills at once an image that did not take the quit", async () => {
    const answers: Array<(context: ReturnType<typeof runningSetup>) => void> = [
      ({ answer }) => answer({ takesMs: 2_000, failure: forwardFailure("no answer", { kind: "no-handshake", waitedMs: 2_000 }) }),
      ({ answer }) => answer({ failure: forwardFailure("connect ECONNREFUSED", { kind: "refused" }) }),
      ({ context }) => {
        context.callTool = async () => ({ isError: true, content: [{ type: "text", text: "No MCP tool named evaluate." }] });
      },
    ];
    for (const prepare of answers) {
      const fixture = runningSetup();
      prepare(fixture);

      expect(await stop(fixture.context, "dev")).toEqual({ name: "dev", killed: [fixture.vm.pid] });
      expect(fixture.context.clock.now - Date.parse("2026-11-13T12:00:00Z")).toBeLessThanOrEqual(2_000);
      expect(fixture.launcher.called("killProcess")).toEqual([{ pid: fixture.vm.pid, imagePath: fixture.vm.imagePath }]);
    }
  });

  it("asks nothing of an image that takes no calls", async () => {
    const { launcher, imagePath, context } = setup();
    const vm = launcher.run(imagePath);
    let asked = false;
    context.callTool = async () => {
      asked = true;
      throw new Error("not asked");
    };

    expect(await stop(context, "dev")).toEqual({ name: "dev", killed: [vm.pid] });
    expect(asked).toBe(false);
  });
});

describe("stop with save", () => {
  it("saves with the save tool, then has the image quit, and says it saved", async () => {
    const { launcher, vm, calls, answer, saves, endpointFile, context } = runningSetup();
    saves();
    answer({ exits: true });
    let listed = false;
    context.listTools = async () => {
      listed = true;
      return [];
    };

    expect(await stop(context, "dev", { save: true })).toEqual({ name: "dev", killed: [], saved: true });
    expect(calls).toEqual([
      { endpoint: { url: "http://127.0.0.1:7001/", pid: vm.pid }, ...saveCall },
      {
        endpoint: { url: "http://127.0.0.1:7001/", pid: vm.pid },
        name: "evaluate",
        args: quitCode,
        options: { minimumMs: 2_000, endsImage: true },
      },
    ]);
    expect(listed).toBe(false);
    expect(launcher.called("killProcess")).toEqual([]);
    expect(fs.existsSync(endpointFile)).toBe(false);
  });

  it("kills the VMs left once the image saved: one beside it, and one that did not quit in time", async () => {
    const { launcher, vm, imagePath, answer, saves, context } = runningSetup();
    const beside = launcher.run(imagePath, { headless: false });
    saves();
    answer({});

    expect(await stop(context, "dev", { save: true })).toEqual({ name: "dev", killed: [vm.pid, beside.pid], saved: true });
    expect(context.clock.now - Date.parse("2026-11-13T12:00:00Z")).toBe(3_000);
    expect(launcher.called("killProcess")).toEqual([{ pid: vm.pid, imagePath: vm.imagePath }, { pid: beside.pid, imagePath: beside.imagePath }]);
    expect(launcher.processes).toEqual([]);
  });

  it("leaves the image running at once when the save answers an error, or answers without writing the file", async () => {
    const cases: Array<[ImageToolResult | undefined, string]> = [
      [
        {
          isError: true,
          content: [
            { type: "text", text: "The image did not save: disk full. It still runs, with its changes unsaved." },
          ],
        },
        'save answered "The image did not save: disk full. It still runs, with its changes unsaved."',
      ],
      [{ isError: true, content: [] }, "save answered an error with no text"],
      [undefined, "save answered, but the image file was not written"],
    ];
    for (const [result, reason] of cases) {
      const { launcher, vm, calls, saves, endpointFile, context } = runningSetup();
      saves({ writes: false, ...(result === undefined ? {} : { result }) });

      await expect(stop(context, "dev", { save: true }), reason).rejects.toMatchObject({
        code: "save-failed",
        message: `Image dev did not save: ${reason}. It still runs: ${killsInstead}`,
        details: { pids: [vm.pid] },
      });
      expect(calls.map((call) => call.name), reason).toEqual(["save"]);
      expect(context.clock.now - Date.parse("2026-11-13T12:00:00Z"), reason).toBe(0);
      expect(launcher.processes, reason).toEqual([vm]);
      expect(launcher.called("killProcess"), reason).toEqual([]);
      expect(fs.existsSync(endpointFile), reason).toBe(true);
    }
  });

  it("leaves running an image whose save goes unanswered, saying whether it began writing", async () => {
    for (const [writes, message] of [
      [false, `Image dev did not save or stop within 60 s, and still runs: ${killsInstead}`],
      [
        true,
        "Image dev began writing its image file but did not stop within 60 s, and still runs: it may still be writing it, and a kill before it is done can leave the file broken. image_list shows when it has stopped.",
      ],
    ] as const) {
      const { launcher, vm, calls, saves, context } = runningSetup();
      saves({
        writes,
        takesMs: 60_000,
        result: forwardFailure("MCP request timed out after 60000ms", { kind: "timeout", waitedMs: 60_000 }),
      });

      await expect(stop(context, "dev", { save: true })).rejects.toMatchObject({
        code: "save-failed",
        message,
        details: { pids: [vm.pid] },
      });
      expect(calls.map((call) => call.name)).toEqual(["save"]);
      expect(context.clock.now - Date.parse("2026-11-13T12:00:00Z")).toBe(60_000);
      expect(launcher.called("killProcess")).toEqual([]);
    }
  });

  it("reads a save whose VM went in the middle of the call from the image file", async () => {
    const lost = runningSetup();
    lost.saves({ writes: false, exits: true, result: forwardFailure("socket hang up", { kind: "closed" }) });
    await expect(stop(lost.context, "dev", { save: true })).rejects.toMatchObject({
      code: "stopped-unsaved",
      message:
        "Image dev stopped without writing its image file, so what it had not saved is lost. image_start starts it as it was last saved.",
    });
    expect(fs.existsSync(lost.endpointFile)).toBe(false);

    const kept = runningSetup();
    kept.saves({ writes: true, exits: true, result: forwardFailure("socket hang up", { kind: "closed" }) });
    expect(await stop(kept.context, "dev", { save: true })).toEqual({ name: "dev", killed: [], saved: true });
    expect(kept.calls.map((call) => call.name)).toEqual(["save"]);
  });

  it("evaluates the save on an image that answers the save tool with a JSON-RPC error", async () => {
    const { calls, answer, saves, context } = runningSetup();
    saves({ writes: false, result: forwardFailure("MCP error -32602: Unknown tool: save", { kind: "answered", rpcCode: -32602 }) });
    answer({ writes: true, exits: true });

    expect(await stop(context, "dev", { save: true })).toEqual({ name: "dev", killed: [], saved: true });
    expect(calls.map((call) => [call.name, call.args])).toEqual([
      ["save", {}],
      ["evaluate", saveCode],
    ]);
  });
});

describe("stop with save, on an image whose MCP server has no save tool", () => {
  it("has the image save itself and quit, and says it saved", async () => {
    const { launcher, vm, calls, answer, endpointFile, context } = runningSetup();
    answer({ writes: true, exits: true });

    expect(await stop(context, "dev", { save: true })).toEqual({ name: "dev", killed: [], saved: true });
    expect(calls).toEqual([
      { endpoint: { url: "http://127.0.0.1:7001/", pid: vm.pid }, ...saveCall },
      {
        endpoint: { url: "http://127.0.0.1:7001/", pid: vm.pid },
        name: "evaluate",
        args: saveCode,
        options: { minimumMs: 60_000, endsImage: true },
      },
    ]);
    expect(launcher.called("killProcess")).toEqual([]);
    expect(fs.existsSync(endpointFile)).toBe(false);
  });

  it("says an image that lists no evaluate tool cannot save, and leaves it running", async () => {
    const { launcher, calls, context } = runningSetup();
    context.listTools = async () => [{ name: "class_get" }, { name: "image_evaluate" }];

    await expect(stop(context, "dev", { save: true })).rejects.toMatchObject({
      code: "save-failed",
      message: "Image dev did not save: it lists no evaluate tool, so it cannot save. It still runs: image_stop without save kills it, and image_start then starts it as it was last saved.",
    });
    expect(calls.map((call) => call.name)).toEqual(["save"]);
    expect(launcher.called("killProcess")).toEqual([]);
  });

  it("waits for the VM to quit once the connection has closed", async () => {
    const { launcher, answer, context } = runningSetup();
    answer({ writes: true });
    let polls = 0;
    const sleep = context.sleep;
    context.sleep = async (ms) => {
      await sleep(ms);
      if (++polls === 2) {
        launcher.processes = [];
      }
    };

    expect(await stop(context, "dev", { save: true })).toEqual({ name: "dev", killed: [], saved: true });
    expect(context.clock.now - Date.parse("2026-11-13T12:00:00Z")).toBe(500);
  });

  it("leaves an image that does not save and quit in time running, and says what it did", async () => {
    for (const [writes, message] of [
      [false, `Image dev did not save or stop within 60 s, and still runs: ${killsInstead}`],
      [
        true,
        "Image dev began writing its image file but did not stop within 60 s, and still runs: it may still be writing it, and a kill before it is done can leave the file broken. image_list shows when it has stopped.",
      ],
    ] as const) {
      const { launcher, vm, answer, endpointFile, context } = runningSetup();
      answer({ writes });

      await expect(stop(context, "dev", { save: true })).rejects.toMatchObject({
        code: "save-failed",
        message,
        details: { pids: [vm.pid] },
      });
      expect(context.clock.now - Date.parse("2026-11-13T12:00:00Z")).toBe(60_000);
      expect(launcher.processes).toEqual([vm]);
      expect(launcher.called("killProcess")).toEqual([]);
      expect(fs.existsSync(endpointFile)).toBe(true);
    }
  });

  it("says when the VM quit without writing its image file", async () => {
    const { answer, endpointFile, context } = runningSetup();
    answer({ exits: true });

    await expect(stop(context, "dev", { save: true })).rejects.toMatchObject({
      code: "stopped-unsaved",
      message:
        "Image dev stopped without writing its image file, so what it had not saved is lost. image_start starts it as it was last saved.",
    });
    expect(fs.existsSync(endpointFile)).toBe(false);
  });

  it("waits for the VM a minute from the connection closing, and no longer for a call left unanswered", async () => {
    const { launcher, answer, context } = runningSetup();
    // A handshake that took most of the minute leaves the quit all of it.
    answer({ writes: true, takesMs: 58_000 });
    let polls = 0;
    const sleep = context.sleep;
    context.sleep = async (ms) => {
      await sleep(ms);
      if (++polls === 40) {
        launcher.processes = [];
      }
    };
    expect(await stop(context, "dev", { save: true })).toEqual({ name: "dev", killed: [], saved: true });
    expect(context.clock.now - Date.parse("2026-11-13T12:00:00Z")).toBe(68_000);

    const unanswered = runningSetup();
    unanswered.answer({
      takesMs: 60_000,
      failure: forwardFailure("MCP request timed out after 60000ms", { kind: "timeout", waitedMs: 60_000 }),
    });
    await expect(stop(unanswered.context, "dev", { save: true })).rejects.toMatchObject({
      code: "save-failed",
      message: `Image dev did not save or stop within 60 s, and still runs: ${killsInstead}`,
      details: { pids: [unanswered.vm.pid] },
    });
    expect(unanswered.context.clock.now - Date.parse("2026-11-13T12:00:00Z")).toBe(60_000);
    expect(unanswered.launcher.processes).toEqual([unanswered.vm]);
  });

  it("reads a call that failed on a VM that has gone as a stop, not as a refusal", async () => {
    const { answer, endpointFile, context } = runningSetup();
    answer({ exits: true, failure: forwardFailure("HTTP 502 Bad Gateway", { kind: "other" }) });

    await expect(stop(context, "dev", { save: true })).rejects.toMatchObject({
      code: "stopped-unsaved",
      message:
        "Image dev stopped without writing its image file, so what it had not saved is lost. image_start starts it as it was last saved.",
    });
    expect(fs.existsSync(endpointFile)).toBe(false);
  });

  it("leaves the image running when it does not take the save, saying why at once", async () => {
    const reject = (error: Error) => async () => {
      throw error;
    };
    const cases: Array<[string, (context: ReturnType<typeof runningSetup>["context"]) => void, string]> = [
      [
        "a listing that times out",
        (context) => {
          context.listTools = reject(forwardFailure("MCP request timed out after 10000ms", { kind: "timeout", waitedMs: 10_000 }));
        },
        "it did not answer within 10 s",
      ],
      [
        "a handshake that times out",
        (context) => {
          context.callTool = reject(forwardFailure("MCP initialize timed out after 60000ms", { kind: "no-handshake", waitedMs: 60_000 }));
        },
        "it did not answer within 60 s",
      ],
      [
        "a refused connection",
        (context) => {
          context.callTool = reject(forwardFailure("connect ECONNREFUSED 127.0.0.1:7001", { kind: "refused" }));
        },
        "it refused the connection",
      ],
      [
        "a JSON-RPC error",
        (context) => {
          context.callTool = reject(forwardFailure("MCP error -32601: Method not found", { kind: "answered", rpcCode: -32601 }));
        },
        "it answered MCP error -32601: Method not found",
      ],
      [
        "a listing whose connection closed",
        (context) => {
          context.listTools = reject(forwardFailure("socket hang up", { kind: "closed" }));
        },
        "it closed the connection",
      ],
      [
        "a listing with no tools in it",
        (context) => {
          context.listTools = reject(new Error("MCP tools/list response did not include result.tools"));
        },
        "it gave no answer an MCP client can read",
      ],
      [
        "an HTTP error status",
        (context) => {
          context.callTool = reject(forwardFailure("HTTP 500 Internal Server Error", { kind: "other" }));
        },
        "it gave no answer an MCP client can read",
      ],
      [
        "an answer that is not JSON",
        (context) => {
          context.callTool = reject(
            forwardFailure("MCP response was not valid JSON: Unexpected token '<'", { kind: "other" }),
          );
        },
        "it gave no answer an MCP client can read",
      ],
      [
        "an error result",
        (context) => {
          context.callTool = async (_endpoint, name) =>
            name === "save"
              ? noSaveTool
              : {
                  content: [{ type: "text", text: "Evaluation failed: the image is read-only\nStopped in: Foo>>bar" }],
                  isError: true,
                };
        },
        'evaluate answered "Evaluation failed: the image is read-only"',
      ],
    ];
    for (const [label, arrange, reason] of cases) {
      const { launcher, vm, endpointFile, context } = runningSetup();
      arrange(context);

      await expect(stop(context, "dev", { save: true }), label).rejects.toMatchObject({
        code: "save-failed",
        message: `Image dev did not save: ${reason}. It still runs: ${killsInstead}`,
        details: { pids: [vm.pid] },
      });
      expect(context.clock.now - Date.parse("2026-11-13T12:00:00Z"), label).toBe(0);
      expect(launcher.processes, label).toEqual([vm]);
      expect(launcher.called("killProcess"), label).toEqual([]);
      expect(fs.existsSync(endpointFile), label).toBe(true);
    }
  });

  it("says an image that takes no calls cannot save itself, and one that is starting cannot yet", async () => {
    const { launcher, imagePath, dir, context } = setup();
    const listed: unknown[] = [];
    context.listTools = async (endpoint) => {
      listed.push(endpoint);
      return [];
    };
    const vm = launcher.run(imagePath);

    await expect(stop(context, "dev", { save: true })).rejects.toMatchObject({
      code: "no-endpoint",
      message: `Image dev runs as pid ${vm.pid} but takes no calls: not started by this PLexus, so it cannot save itself. image_stop without save kills that VM; image_start then starts it as it was last saved.`,
      details: { pids: [vm.pid] },
    });

    launcher.processes = [];
    const starting = launcher.run(imagePath, { script: path.join(dir, "plexus", "start.st") });
    await expect(stop(context, "dev", { save: true })).rejects.toMatchObject({
      code: "starting",
      message: `Image dev is starting as pid ${starting.pid}: its MCP server does not answer yet. Call it again once image_list shows it running.`,
    });
    expect(listed).toEqual([]);
    expect(launcher.called("killProcess")).toEqual([]);
  });

  it("kills a VM left on the image beside the one that saved", async () => {
    const { launcher, imagePath, answer, context } = runningSetup();
    const other = launcher.run(imagePath, { headless: false });
    answer({ writes: true, exits: true });

    expect(await stop(context, "dev", { save: true })).toEqual({ name: "dev", killed: [other.pid], saved: true });
    expect(launcher.called("killProcess")).toEqual([{ pid: other.pid, imagePath: other.imagePath }]);
    expect(launcher.processes).toEqual([]);
  });

  it("saves with the save tool, or evaluates the save on an image without it, over HTTP", async () => {
    for (const [hasSave, quitWith] of [
      [true, quitCode],
      [false, saveCode],
    ] as const) {
      const { launcher, dir, imagePath, context } = setup();
      const vm = launcher.run(imagePath);
      const called: unknown[] = [];
      const server = http.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          const message = JSON.parse(body) as {
            id?: string;
            method: string;
            params?: { name?: string; arguments?: unknown };
          };
          const reply = (result: unknown) => {
            response.writeHead(message.id === undefined ? 202 : 200, { "content-type": "application/json" });
            response.end(message.id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
          };
          if (message.method === "tools/call") {
            called.push({ name: message.params?.name, args: message.params?.arguments });
            if (message.params?.name === "save") {
              if (hasSave) {
                writeImageFile(imagePath);
              }
              reply(hasSave ? savedAnswer : noSaveTool);
              return;
            }
            // The VM's exit closes the socket unanswered, once an evaluated save wrote the file.
            if (!hasSave) {
              writeImageFile(imagePath);
            }
            launcher.processes = [];
            request.socket.destroy();
            return;
          }
          reply(
            message.method === "tools/list"
              ? { tools: [{ name: "evaluate", inputSchema: { type: "object" } }] }
              : { protocolVersion: "2025-06-18", capabilities: {} },
          );
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        writeEndpoint(dir, { port: (server.address() as AddressInfo).port, pid: vm.pid });
        const { listTools, callTool } = imagesContext({ home: context.home });

        expect(await stop({ ...context, listTools, callTool }, "dev", { save: true })).toEqual({
          name: "dev",
          killed: [],
          saved: true,
        });
        expect(called).toEqual([
          { name: "save", args: {} },
          { name: "evaluate", args: quitWith },
        ]);
      } finally {
        server.close();
      }
    }
  });

  it("is done when nothing runs the image, asking nothing", async () => {
    const { context } = setup();
    context.listTools = async () => {
      throw new Error("asked");
    };
    expect(await stop(context, "dev", { save: true })).toEqual({ name: "dev", killed: [] });
  });
});

describe("delete", () => {
  it("removes the image's directory, then the launcher's logs of its starts", async () => {
    const { home, launcher, dir, context } = setup();
    launcher.deleteLaunchLogs = async (input) => {
      launcher.calls.push({ method: "deleteLaunchLogs", input });
      expect(fs.existsSync(dir)).toBe(false);
    };
    expect(await deleteImage(context, "dev")).toEqual({ name: "dev" });
    expect(fs.readdirSync(storeRoot(home))).toEqual([]);
    expect(fs.readdirSync(tmpRoot(home))).toEqual([]);
    expect(launcher.called("deleteLaunchLogs")).toEqual([{ image: "dev" }]);
  });

  it("names the logs by the image's name on disk, which holds its scope", async () => {
    const home = tempHome();
    const launcher = new FakeLauncher(home);
    writeLauncherImage(launcher.imageDir("shop-dev"), "shop-dev");
    const context = testContext(home, launcher, { scope: "shop" });

    await deleteImage(context, "dev");
    expect(launcher.called("deleteLaunchLogs")).toEqual([{ image: "shop-dev" }]);
  });

  it("is done when the launcher cannot delete the logs", async () => {
    const { home, launcher, context } = setup();
    launcher.deleteLogsFailure = new Error("no launcher installation");
    expect(await deleteImage(context, "dev")).toEqual({ name: "dev" });
    expect(fs.readdirSync(storeRoot(home))).toEqual([]);
  });

  it("removes an image whose create ended before it was done", async () => {
    const { home, context } = setup();
    fs.mkdirSync(path.join(storeRoot(home), "half", "plexus"), { recursive: true });
    fs.writeFileSync(
      path.join(storeRoot(home), "half", "plexus", "building"),
      JSON.stringify({ pid: 2_147_483_646, at: new Date(context.now()).toISOString() }),
    );

    await deleteImage(context, "half");
    expect(fs.readdirSync(storeRoot(home))).toEqual(["dev"]);
  });

  it("refuses an image a create is still making", async () => {
    const { dir, context } = setup();
    fs.mkdirSync(path.join(dir, "plexus"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "plexus", "building"),
      JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString() }),
    );

    await expect(deleteImage(context, "dev")).rejects.toMatchObject({
      code: "building",
      message: `Image dev is still being created by process ${process.pid}; image_list shows it as creating until it is done.`,
      details: { pid: process.pid },
    });
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("leaves the VM of an image a create is still making to that create", async () => {
    const { launcher, imagePath, dir, context } = setup();
    launcher.run(imagePath);
    fs.mkdirSync(path.join(dir, "plexus"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "plexus", "building"),
      JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString() }),
    );

    await expect(stop(context, "dev")).rejects.toMatchObject({ code: "building", details: { pid: process.pid } });
    expect(launcher.called("killProcess")).toEqual([]);
  });

  it("refuses an image whose create has not written its claim yet", async () => {
    const { dir, context } = setup();
    fs.mkdirSync(path.join(dir, "plexus"), { recursive: true });
    fs.writeFileSync(path.join(dir, "plexus", "building"), "");
    const now = new Date(context.now());
    fs.utimesSync(path.join(dir, "plexus", "building"), now, now);

    const refused = await deleteImage(context, "dev").catch((caught: unknown) => caught);
    expect(refused).toMatchObject({
      code: "building",
      message: "Image dev is still being created; image_list shows it as creating until it is done.",
    });
    expect((refused as { details?: unknown }).details).toBeUndefined();
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("refuses while a VM runs the image", async () => {
    const { launcher, imagePath, dir, context } = setup();
    const vm = launcher.run(imagePath);

    await expect(deleteImage(context, "dev")).rejects.toMatchObject({
      code: "image-running",
      message: `Image dev is running as pid ${vm.pid}. Stop it with image_stop before deleting it.`,
      details: { pids: [vm.pid] },
    });
    expect(fs.existsSync(dir)).toBe(true);
    expect(launcher.called("deleteLaunchLogs")).toEqual([]);
  });

  it("deletes only the image whose identity it is given", async () => {
    const { dir, imagePath, context } = setup();
    fs.mkdirSync(path.join(dir, "plexus"), { recursive: true });
    const identity = imageIdentity(imageFiles(context, "dev"));
    fs.writeFileSync(path.join(dir, "plexus", "created.properties"), "created=since\n");

    await expect(deleteImage(context, "dev", identity)).rejects.toMatchObject({ code: "no-such-image" });
    expect(fs.existsSync(imagePath)).toBe(true);
    await deleteImage(context, "dev", imageIdentity(imageFiles(context, "dev")));
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("refuses while a start is launching it", async () => {
    const { dir, context } = setup();
    fs.mkdirSync(path.join(dir, "plexus"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "plexus", "launch.lock"),
      JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString() }),
    );

    await expect(deleteImage(context, "dev")).rejects.toMatchObject({
      code: "being-started",
      message: `Image dev is being started by process ${process.pid}: image_list shows when it runs.`,
    });
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("refuses an image that is not there", async () => {
    const { context } = setup();
    await expect(deleteImage(context, "other")).rejects.toMatchObject({
      code: "no-such-image",
      message: "There is no image other. image_list names the images there are; image_create makes one.",
    });
  });
});

describe("removing an image's directory", () => {
  /** Has renaming `dir` fail as Windows does while it holds it, `times` times. */
  function held(dir: string, times: number): { renames: () => number; restore: () => void } {
    const rename = fs.renameSync.bind(fs);
    let renames = 0;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(from) === dir && ++renames <= times) {
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${dir}'`), { code: "EBUSY" });
      }
      rename(from, to);
    }) as typeof fs.renameSync);
    return { renames: () => renames, restore: () => spy.mockRestore() };
  }

  it("tries again on Windows while the directory is held, as Windows holds it after a VM that ran in it ends", async () => {
    const { home, dir } = setup();
    const holding = held(dir, 2);
    try {
      await removeDirectory(home, dir, { platform: "win32" });
    } finally {
      holding.restore();
    }
    expect(holding.renames()).toBe(3);
    expect(fs.readdirSync(storeRoot(home))).toEqual([]);
    expect(fs.readdirSync(tmpRoot(home))).toEqual([]);
  });

  it("fails at once on other systems, where a held directory stays held", async () => {
    const { home, dir } = setup();
    const holding = held(dir, 1);
    try {
      await expect(removeDirectory(home, dir, { platform: "linux" })).rejects.toMatchObject({ code: "EBUSY" });
    } finally {
      holding.restore();
    }
    expect(holding.renames()).toBe(1);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("fails at once on Windows too when told not to wait, as the sweep of leftovers does", async () => {
    const { home, dir } = setup();
    const holding = held(dir, 1);
    try {
      await expect(removeDirectory(home, dir, { wait: false, platform: "win32" })).rejects.toMatchObject({
        code: "EBUSY",
      });
    } finally {
      holding.restore();
    }
    expect(holding.renames()).toBe(1);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("leaves in tmp, named after this process, what it cannot remove once out of the store", async () => {
    const { home, dir } = setup();
    const remove = fs.promises.rm.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      if (path.dirname(String(target)) === tmpRoot(home)) {
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${String(target)}'`), { code: "EBUSY" });
      }
      await remove(target, options);
    });
    try {
      await removeDirectory(home, dir);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readdirSync(storeRoot(home))).toEqual([]);
    expect(fs.readdirSync(tmpRoot(home)).map(ownerOf)).toEqual([process.pid]);
  });

  /** Has every rename into tmp fail, as it does when tmp is on another volume than the store. */
  function tmpElsewhere(home: string): () => void {
    const rename = fs.renameSync.bind(fs);
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (path.dirname(String(to)) === tmpRoot(home)) {
        throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${String(from)}'`), {
          code: "EXDEV",
        });
      }
      rename(from, to);
    }) as typeof fs.renameSync);
    return () => spy.mockRestore();
  }

  it("removes the directory beside itself when tmp is on another volume than the store", async () => {
    const { home, dir } = setup();
    const restore = tmpElsewhere(home);
    try {
      await removeDirectory(home, dir);
    } finally {
      restore();
    }
    expect(fs.readdirSync(storeRoot(home))).toEqual([]);
  });

  it("leaves what it cannot remove there under a name no list shows, named after this process", async () => {
    const { home, dir, context } = setup();
    const restore = tmpElsewhere(home);
    const remove = fs.promises.rm.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      if (path.dirname(String(target)) === storeRoot(home)) {
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${String(target)}'`), { code: "EBUSY" });
      }
      await remove(target, options);
    });
    try {
      await removeDirectory(home, dir);
    } finally {
      spy.mockRestore();
      restore();
    }
    const left = fs.readdirSync(storeRoot(home));
    expect(left.map(ownerOf)).toEqual([process.pid]);
    expect(left[0]).toMatch(new RegExp(`^${buildPrefix}`));
    expect(await list(context)).toEqual([]);
  });
});
