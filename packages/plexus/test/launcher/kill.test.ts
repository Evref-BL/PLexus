import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endTree, killTreeNow, signalTree } from "../../src/launcher/kill.js";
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
        await expect(signalTree(pid, "SIGTERM"), String(pid)).rejects.toMatchObject({ code: "EINVAL" });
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
