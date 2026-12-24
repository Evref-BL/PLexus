import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endTree, killTreeNow, StartedVms } from "../../src/launcher/kill.js";
import { tempHome } from "../support/fakeLauncher.js";
import { childPid, isAlive, writeFakeImage } from "../support/fakeVm.js";

const leftovers: number[] = [];
afterEach(() => {
  for (const pid of leftovers.splice(0)) {
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
  }
});

describe("a kill", () => {
  it("refuses a pid no VM has, which would signal a group or every process, and signals nothing", async () => {
    const signalled: number[] = [];
    const kill = vi.spyOn(process, "kill").mockImplementation((pid: number) => {
      signalled.push(pid);
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    try {
      for (const pid of [1, 0, -1, -42, 1.5, Number.NaN, 2 ** 31]) {
        await expect(endTree(pid), String(pid)).rejects.toMatchObject({ code: "EINVAL" });
        killTreeNow(pid);
      }
    } finally {
      kill.mockRestore();
    }
    expect(signalled).toEqual([]);
  });

  // Windows has no signal to ask with: taskkill ends the tree outright.
  it.skipIf(process.platform === "win32")(
    "asks what the VM started to stop only once the VM is gone, and gives it its time to clean up",
    async () => {
      const imagePath = path.join(tempHome(), "dev", "dev.image");
      writeFakeImage(imagePath, "daemon");
      const vm = spawn(process.execPath, [imagePath], { detached: true, stdio: "ignore" });
      leftovers.push(vm.pid!);
      await vi.waitFor(() => expect(childPid(imagePath)).toBeDefined(), { timeout: 5_000, interval: 20 });
      const daemon = childPid(imagePath)!;
      leftovers.push(daemon);

      await endTree(vm.pid!, { killGraceMs: 1_000, groupGraceMs: 2_000 });

      const log = fs.readFileSync(path.join(path.dirname(imagePath), "daemon.log"), "utf8").split(/\r?\n/);
      expect(log[0]).toMatch(/^ppid=\d+$/);
      expect(log[0]).not.toBe(`ppid=${vm.pid}`);
      expect(log[1]).toBe("cleaned");
      expect([isAlive(vm.pid!), isAlive(daemon)]).toEqual([false, false]);
    },
  );
});

describe("the VMs a process started", () => {
  /** A detached VM that started a process deaf to the request to stop. */
  async function startedVm(vms: StartedVms) {
    const imagePath = path.join(tempHome(), "dev", "dev.image");
    writeFakeImage(imagePath, "parent");
    const vm = spawn(process.execPath, [imagePath], { detached: true, stdio: "ignore" });
    const pid = vm.pid!;
    leftovers.push(pid);
    vms.started(pid);
    const ended = new Promise<void>((resolve) => vm.once("exit", () => resolve(vms.ended(pid))));
    await vi.waitFor(() => expect(childPid(imagePath)).toBeDefined(), { timeout: 5_000, interval: 20 });
    const child = childPid(imagePath)!;
    leftovers.push(child);
    return { pid, child, ended };
  }

  it.skipIf(process.platform === "win32")("are killed outright with what outlived them", async () => {
    const vms = new StartedVms();
    const { pid, child, ended } = await startedVm(vms);
    process.kill(pid, "SIGTERM");
    await ended;
    expect(vms.runs(pid)).toBe(false);
    expect(isAlive(child)).toBe(true);

    vms.vm(pid).killNow();
    await vi.waitFor(() => expect(isAlive(child)).toBe(false), { timeout: 2_000, interval: 20 });
  });

  it("are never taken for another process that got a pid since", async () => {
    const vms = new StartedVms();
    const { pid } = await startedVm(vms);
    const vm = vms.vm(pid);
    const kill = vi.spyOn(process, "kill");
    try {
      // Told it ended, with nothing left: whatever has the pid now is another's.
      kill.mockImplementationOnce(() => {
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      });
      vms.ended(pid);
      vm.killNow();
      await vm.end({});
    } finally {
      kill.mockRestore();
    }
    expect(isAlive(pid)).toBe(true);
    await endTree(pid, { killGraceMs: 500, groupGraceMs: 100 });
  });

  it.skipIf(process.platform === "win32")("are ended without a signal to a process that got the pid within the grace", async () => {
    const vms = new StartedVms();
    const pid = 45_678;
    const signalled: Array<[number, unknown]> = [];
    let groupLeft = true;
    const kill = vi.spyOn(process, "kill").mockImplementation((target: number, signal?: string | number) => {
      if (signal !== 0) signalled.push([target, signal]);
      if (target === -pid && !groupLeft) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      return true;
    });
    try {
      vms.started(pid);
      const ending = vms.vm(pid).end({ killGraceMs: 100, groupGraceMs: 100 });
      groupLeft = false;
      vms.ended(pid);
      // Another process has the pid by now, and leads a group.
      groupLeft = true;
      await ending;
    } finally {
      kill.mockRestore();
    }
    expect(signalled).toEqual([[pid, "SIGTERM"]]);
  });

  it("are each known apart from a later one that got the same pid", async () => {
    const vms = new StartedVms();
    const pid = 45_678;
    const signalled: Array<[number, unknown]> = [];
    let groupLeft = false;
    const kill = vi.spyOn(process, "kill").mockImplementation((target: number, signal?: string | number) => {
      if (signal !== 0) signalled.push([target, signal]);
      if (signal === 0 && target === -pid && groupLeft) return true;
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    try {
      vms.started(pid);
      const first = vms.vm(pid);
      vms.ended(pid);
      vms.started(pid);
      const second = vms.vm(pid);
      expect([first.runs(), second.runs()]).toEqual([false, true]);
      await first.end({ killGraceMs: 1, groupGraceMs: 1 });
      first.killNow();
      expect(signalled).toEqual([]);
      second.killNow();
      expect(signalled.splice(0)).toContainEqual([pid, "SIGKILL"]);

      // Nor is a group the second left the first's. Windows has no groups: nothing is left there.
      groupLeft = true;
      vms.ended(pid);
      first.killNow();
      expect(signalled).toEqual([]);
      second.killNow();
      expect(signalled.map(([target]) => target)).toEqual(process.platform === "win32" ? [] : [-pid, pid]);
    } finally {
      kill.mockRestore();
    }
  });
});
