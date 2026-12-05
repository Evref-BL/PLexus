import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { claimContent, readClaim, removeStaleClaim, takeClaim } from "../../src/images/claims.js";
import { FakeLauncher, tempHome, testContext } from "../support/fakeLauncher.js";

function setup() {
  const home = tempHome();
  const context = testContext(home, new FakeLauncher(home));
  return { home, context, file: path.join(home, "launch.lock") };
}

/** A pid no process has. */
const deadPid = 2_147_483_646;

describe("a claim", () => {
  it("is held by one taker at a time, and released by it", () => {
    const { home, context, file } = setup();
    const first = takeClaim(context, file, 60_000);
    expect("release" in first).toBe(true);
    expect(takeClaim(context, file, 60_000)).toEqual({
      heldBy: { pid: process.pid, at: new Date(context.now()).toISOString() },
    });

    (first as { release: () => void }).release();
    expect(readClaim(context, file, 60_000)).toEqual({ state: "free" });
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("is not removed by a release once another process holds it", () => {
    const { context, file } = setup();
    const taken = takeClaim(context, file, 60_000) as { release: () => void };
    const theirs = JSON.stringify({ pid: process.pid, at: "2026-11-13T12:00:01.000Z" });
    fs.writeFileSync(file, theirs);

    taken.release();
    expect(fs.readFileSync(file, "utf8")).toBe(theirs);
  });

  it("is taken over from a holder whose pid names no process", () => {
    for (const pid of [2 ** 31, 0, -1]) {
      const { context, file } = setup();
      fs.writeFileSync(file, JSON.stringify({ pid, at: new Date(context.now()).toISOString() }));

      expect("release" in takeClaim(context, file, 60_000), String(pid)).toBe(true);
    }
  });

  // Windows has no process this one may not ask whether it runs.
  it.skipIf(process.platform === "win32")("is held by a process this one may not signal", () => {
    const { context, file } = setup();
    fs.writeFileSync(file, JSON.stringify({ pid: 1, at: new Date(context.now()).toISOString() }));

    expect(takeClaim(context, file, 60_000)).toEqual({ heldBy: { pid: 1, at: new Date(context.now()).toISOString() } });
  });

  it("is taken over from a holder that is gone", () => {
    const { home, context, file } = setup();
    fs.writeFileSync(file, JSON.stringify({ pid: deadPid, at: "2026-11-13T12:00:00.000Z" }));

    const taken = takeClaim(context, file, 60_000);
    expect("release" in taken).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(claimContent(context));
    expect(fs.readdirSync(home)).toEqual(["launch.lock"]);
  });

  it("is not removed as stale, even for a moment, once another process made it in place of the stale one", () => {
    const { home, context, file } = setup();
    const stale = JSON.stringify({ pid: deadPid, at: "2026-11-13T12:00:00.000Z" });
    const fresh = JSON.stringify({ pid: process.pid, at: "2026-11-13T12:00:00.000Z" });
    fs.writeFileSync(file, fresh);
    // A third process tries to make the claim each time the remover reads.
    const read = fs.readFileSync.bind(fs) as (file: string, encoding: "utf8") => string;
    const madeMeanwhile: boolean[] = [];
    const reading = vi.spyOn(fs, "readFileSync").mockImplementation(((target: string, encoding: "utf8") => {
      try {
        fs.writeFileSync(file, "a third process's", { flag: "wx" });
        madeMeanwhile.push(true);
      } catch {
        madeMeanwhile.push(false);
      }
      return read(target, encoding);
    }) as typeof fs.readFileSync);
    try {
      removeStaleClaim(context, file, stale);
    } finally {
      reading.mockRestore();
    }

    expect(madeMeanwhile).not.toContain(true);
    expect(fs.readFileSync(file, "utf8")).toBe(fresh);
    expect(fs.readdirSync(home)).toEqual(["launch.lock"]);
  });

  it("left stale to the process removing it, which a remover that died does not hold off", () => {
    const { context, file } = setup();
    const stale = JSON.stringify({ pid: deadPid, at: "2026-11-13T12:00:00.000Z" });
    fs.writeFileSync(file, stale);
    fs.writeFileSync(`${file}.removing`, JSON.stringify({ pid: process.pid, at: new Date(context.now()).toISOString() }));

    expect(takeClaim(context, file, 60_000)).toEqual({});
    expect(fs.readFileSync(file, "utf8")).toBe(stale);

    fs.writeFileSync(`${file}.removing`, JSON.stringify({ pid: deadPid, at: new Date(context.now()).toISOString() }));
    expect("release" in takeClaim(context, file, 60_000)).toBe(true);
    expect(fs.existsSync(`${file}.removing`)).toBe(false);
  });
});
