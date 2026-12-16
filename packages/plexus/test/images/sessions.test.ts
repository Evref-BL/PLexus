import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { list } from "../../src/images/list.js";
import { endUse, recordUse } from "../../src/images/sessions.js";
import { FakeLauncher, tempHome, testContext, writeLauncherImage } from "../support/fakeLauncher.js";

/** A store of one image, `dev`, at a time the test sets, and its sessions as `list` says them. */
function store() {
  const home = tempHome();
  const launcher = new FakeLauncher(home);
  writeLauncherImage(launcher.imageDir("dev"), "dev");
  const plexus = path.join(launcher.imageDir("dev"), "plexus");
  fs.mkdirSync(plexus, { recursive: true });
  const clock = { now: Date.now() };
  const context = { ...testContext(home, launcher), now: () => clock.now };
  const directory = path.join(plexus, "sessions");
  return {
    context,
    clock,
    plexus,
    files: () => fs.readdirSync(directory),
    write: (name: string, text: string) => {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, name), text);
    },
    sessions: async () => (await list(context, "dev"))[0].sessions,
  };
}

const host = { name: "codex", version: "0.155.0" };

describe("the sessions of an image", () => {
  it("keeps when a session first and last used it, and that it created it", async () => {
    const { context, clock, sessions } = store();
    expect(await sessions()).toBeUndefined();
    const first = new Date(clock.now).toISOString();
    recordUse(context, "dev", { id: "one", host, project: "/work/shop", created: true });
    clock.now += 60_000;
    recordUse(context, "dev", { id: "one", host, project: "/work/shop", started: true });
    recordUse(context, "dev", { id: "one", host, project: "/work/shop" });

    expect(await sessions()).toEqual([
      {
        id: "one",
        host,
        project: "/work/shop",
        created: true,
        started: true,
        firstUsed: first,
        lastUsed: new Date(clock.now).toISOString(),
        pid: process.pid,
      },
    ]);
  });

  it("says the latest session first, and no pid of one whose server closed, died, ran before the machine started or is long silent", async () => {
    const { context, clock, write, sessions } = store();
    const at = (ms: number) => new Date(ms).toISOString();
    const record = (id: string, last: number, pid: number) =>
      write(`${id}.properties`, `id=${id}\nfirst=${at(last)}\nlast=${at(last)}\npid=${pid}\n`);
    record("died", clock.now - 3_000, 2 ** 30);
    record("before-boot", clock.now - os.uptime() * 1000 - 60_000, process.pid);
    recordUse(context, "dev", { id: "closed" });
    endUse(context, "dev", "closed");
    clock.now += 1_000;
    recordUse(context, "dev", { id: "runs" });

    expect((await sessions())?.map(({ id, pid }) => [id, pid])).toEqual([
      ["runs", process.pid],
      ["closed", undefined],
      ["died", undefined],
      ["before-boot", undefined],
    ]);
    // Its pid may be another process's by then.
    clock.now += 8 * 24 * 60 * 60_000;
    expect((await sessions())?.map(({ pid }) => pid)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("reads as one the session that several servers serve, live until the last closes", async () => {
    const { context, clock, files, write, sessions } = store();
    const at = (ms: number) => new Date(ms).toISOString();
    write("other.properties", `id=one\ncreated=true\nfirst=${at(clock.now - 9_000)}\nlast=${at(clock.now - 5_000)}\npid=${process.ppid}\n`);
    recordUse(context, "dev", { id: "one", started: true });
    expect(files()).toHaveLength(2);
    endUse(context, "dev", "one");

    expect(await sessions()).toEqual([
      { id: "one", created: true, started: true, firstUsed: at(clock.now - 9_000), lastUsed: at(clock.now), pid: process.ppid },
    ]);
  });

  it("takes over what a session's earlier servers recorded, once they are gone", async () => {
    const { context, clock, files, write, sessions } = store();
    const first = new Date(clock.now - 9_000).toISOString();
    write("gone.properties", `id=one\ncreated=true\nfirst=${first}\nlast=${first}\n`);
    recordUse(context, "dev", { id: "one" });
    expect(files()).toHaveLength(1);
    expect((await sessions())?.[0]).toMatchObject({ created: true, firstUsed: first, pid: process.pid });
  });

  it("takes any id, and leaves out what is no record", async () => {
    const { context, files, plexus, write, sessions } = store();
    recordUse(context, "dev", { id: "../../../escaped" });
    write("half.properties", "id=half\n");
    write("writing-1-00000000", "id=temporary\n");

    expect((await sessions())?.map(({ id }) => id)).toEqual(["../../../escaped"]);
    expect(files()).toHaveLength(3);
    expect(fs.readdirSync(plexus)).toEqual(["sessions"]);
  });

  it("keeps the twenty latest sessions, and those that still run", async () => {
    const { context, clock, sessions } = store();
    recordUse(context, "dev", { id: "runs" });
    for (let each = 1; each <= 25; each += 1) {
      clock.now += 1_000;
      recordUse(context, "dev", { id: `ended-${each}` });
      endUse(context, "dev", `ended-${each}`);
    }
    const ids = (await sessions())?.map(({ id }) => id);
    expect(ids).toHaveLength(21);
    expect(ids?.slice(0, 2)).toEqual(["ended-25", "ended-24"]);
    expect(ids?.at(-1)).toBe("runs");
  });

  it("brings back no image that was deleted, and fails for none", () => {
    const { context, plexus } = store();
    fs.rmSync(path.dirname(plexus), { recursive: true });
    recordUse(context, "dev", { id: "one" });
    endUse(context, "dev", "one");
    expect(fs.existsSync(path.dirname(plexus))).toBe(false);
  });
});
