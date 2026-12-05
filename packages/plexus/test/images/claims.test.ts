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

type Taken = ReturnType<typeof takeClaim>;
type Released = { release: () => Promise<void> };

function holds(taken: Taken): boolean {
  return "release" in taken;
}

/**
 * Runs `meanwhile` once, as a process removes the claim `file` names: as it
 * removes it, or moves it aside to.
 */
function onceRemoving(file: string, meanwhile: () => void): () => void {
  const remove = fs.rmSync.bind(fs);
  const rename = fs.renameSync.bind(fs);
  let done = false;
  const before = (target: fs.PathLike) => {
    if (!done && String(target) === file) {
      done = true;
      meanwhile();
    }
  };
  const spies = [
    vi.spyOn(fs, "rmSync").mockImplementation(((target: fs.PathLike, options?: fs.RmOptions) => {
      before(target);
      remove(target, options);
    }) as typeof fs.rmSync),
    vi.spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      before(from);
      rename(from, to);
    }) as typeof fs.renameSync),
  ];
  return () => spies.forEach((spy) => spy.mockRestore());
}

describe("a claim", () => {
  it("is held by one taker at a time, and released by it", async () => {
    const { home, context, file } = setup();
    const first = takeClaim(context, file, 60_000);
    expect("release" in first).toBe(true);
    expect(takeClaim(context, file, 60_000)).toEqual({
      heldBy: { pid: process.pid, at: new Date(context.now()).toISOString() },
    });

    await (first as Released).release();
    expect(readClaim(context, file, 60_000)).toEqual({ state: "free" });
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("is not removed by a release once another process holds it", async () => {
    const { context, file } = setup();
    const taken = takeClaim(context, file, 60_000) as Released;
    const theirs = JSON.stringify({ pid: process.pid, at: "2026-11-13T12:00:01.000Z" });
    fs.writeFileSync(file, theirs);

    await taken.release();
    expect(fs.readFileSync(file, "utf8")).toBe(theirs);
  });

  it("is taken over from a holder whose pid names no process", () => {
    for (const pid of [2 ** 31, 0, -1]) {
      const { context, file } = setup();
      fs.writeFileSync(file, JSON.stringify({ pid, at: new Date(context.now()).toISOString() }));

      expect(holds(takeClaim(context, file, 60_000)), String(pid)).toBe(true);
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
    fs.writeFileSync(file, JSON.stringify({ pid: deadPid, at: "2026-11-13T12:00:00.000Z" }));
    const stale = readClaim(context, file, 60_000) as { state: "stale"; identity: string };
    fs.rmSync(file);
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
      removeStaleClaim(context, file, stale.identity);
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

  it("is not taken from a process that took it after its holder released it, by a remover that found it stale before", async () => {
    const { context, file } = setup();
    // Stale to a taker that waits a minute, held to one that waits ten.
    const holder = takeClaim(context, file, 600_000) as Released;
    context.clock.now += 120_000;
    let released: Promise<void> | undefined;
    let third: Taken = {};
    const restore = onceRemoving(file, () => {
      released = holder.release();
      third = takeClaim(context, file, 600_000);
    });
    let second: Taken;
    try {
      second = takeClaim(context, file, 60_000);
    } finally {
      restore();
    }
    await released;

    expect([second, third, takeClaim(context, file, 600_000)].filter(holds)).toHaveLength(1);
  });

  it("is not released from a process that took it after a remover found it stale", async () => {
    const { context, file } = setup();
    const holder = takeClaim(context, file, 600_000) as Released;
    context.clock.now += 120_000;
    let second: Taken = {};
    let third: Taken = {};
    const restore = onceRemoving(file, () => {
      second = takeClaim(context, file, 60_000);
      third = takeClaim(context, file, 600_000);
    });
    try {
      await holder.release();
    } finally {
      restore();
    }

    expect([second, third, takeClaim(context, file, 600_000)].filter(holds)).toHaveLength(1);
  });

  it("is not removed while its taker writes it, by a remover that found an empty one stale", () => {
    const { context, file } = setup();
    // A taker that died before it wrote its claim left it empty.
    fs.writeFileSync(file, "");
    const long = new Date(context.now() - 60_000);
    fs.utimesSync(file, long, long);
    const write = fs.writeFileSync.bind(fs) as (...args: unknown[]) => void;
    let writing: number | undefined;
    // Before the remover's turn, another removed the empty claim, and a third
    // process made its own, which it has not written yet.
    const turn = vi.spyOn(fs, "writeFileSync").mockImplementation(((...args: unknown[]) => {
      if (writing === undefined && String(args[0]) === `${file}.removing`) {
        fs.rmSync(file);
        writing = fs.openSync(file, "wx");
      }
      write(...args);
    }) as typeof fs.writeFileSync);
    let second: Taken;
    try {
      second = takeClaim(context, file, 60_000);
    } finally {
      turn.mockRestore();
    }
    const third = claimContent(context);
    fs.writeSync(writing!, third);
    fs.closeSync(writing!);

    expect(holds(second)).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe(third);
  });

  it("frees its name at once when released, which a Windows volume without POSIX deletes keeps while the claim is open", async () => {
    const { context, file } = setup();
    // As there: a file removed while another process has it open keeps its
    // name until it is closed, and making one of that name fails meanwhile.
    const remove = fs.rmSync.bind(fs);
    const write = fs.writeFileSync.bind(fs) as (...args: unknown[]) => void;
    let deletePending = false;
    const spies = [
      vi.spyOn(fs, "rmSync").mockImplementation(((target: fs.PathLike, options?: fs.RmOptions) => {
        if (String(target) === file) {
          deletePending = true;
        } else {
          remove(target, options);
        }
      }) as typeof fs.rmSync),
      vi.spyOn(fs, "writeFileSync").mockImplementation(((...args: unknown[]) => {
        if (deletePending && String(args[0]) === file) {
          throw Object.assign(new Error(`EPERM: operation not permitted, open '${file}'`), { code: "EPERM" });
        }
        write(...args);
      }) as typeof fs.writeFileSync),
    ];
    try {
      await (takeClaim(context, file, 60_000) as Released).release();
      expect(holds(takeClaim(context, file, 60_000))).toBe(true);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});
