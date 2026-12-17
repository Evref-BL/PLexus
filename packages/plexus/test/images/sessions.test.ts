import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { list } from "../../src/images/list.js";
import { endCall, endUse, recordUse, type CallEnd } from "../../src/images/sessions.js";
import type { ImageCall } from "../../src/types.js";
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
    // A process can have the pid of one that is gone, so the name of its file.
    endUse(context, "dev", "one");
    recordUse(context, "dev", { id: "one" });
    expect((await sessions())?.[0]).toMatchObject({ created: true, firstUsed: first, pid: process.pid });
  });

  it("keeps a session's calls: when each was made and answered, whether it failed, and those still running", async () => {
    const { context, clock, sessions } = store();
    const at = (ms: number) => new Date(ms).toISOString();
    const start = clock.now;
    const call = (tool: string) => {
      const made: ImageCall = { tool, started: at(clock.now), running: true };
      recordUse(context, "dev", { id: "one" }, made);
      return (end: CallEnd) => endCall(context, "dev", "one", made, end);
    };
    const long = call("test_run");
    clock.now += 1_000;
    const twice = [call("test_run"), call("test_run"), call("evaluate")];
    clock.now += 1_000;
    twice[1]("failed");
    clock.now += 1_000;
    twice[0]("answered");
    twice[2]("cancelled");
    const ended = [
      { tool: "test_run", started: at(start + 1_000), ended: at(start + 3_000) },
      { tool: "test_run", started: at(start + 1_000), ended: at(start + 2_000), failed: true },
      { tool: "evaluate", started: at(start + 1_000), ended: at(start + 3_000), cancelled: true },
    ];
    const lasts = { tool: "test_run", started: at(start) };
    const [session] = (await sessions()) ?? [];
    expect(session.lastUsed).toBe(at(start + 3_000));
    expect(session.calls).toHaveLength(4);
    expect(session.calls).toEqual(expect.arrayContaining(ended));
    expect(session.calls?.at(-1)).toEqual({ ...lasts, running: true });

    // One whose server closes before its answer neither runs nor ended.
    endUse(context, "dev", "one");
    long("failed");
    expect((await sessions())?.[0].calls?.at(-1)).toEqual(lasts);
  });

  it("makes good, with the next one, a record that could not be written", async () => {
    const { context, sessions } = store();
    const made = (tool: string): ImageCall => ({ tool, started: new Date().toISOString(), running: true });
    const [lost, next] = [made("test_run"), made("evaluate")];
    recordUse(context, "dev", { id: "one" }, lost);
    const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("held"), { code: "EPERM" });
    });
    endCall(context, "dev", "one", lost, "answered");
    rename.mockRestore();
    expect((await sessions())?.[0].calls?.[0].running).toBe(true);
    recordUse(context, "dev", { id: "one" }, next);
    expect((await sessions())?.[0].calls?.filter(({ running }) => running).map(({ tool }) => tool)).toEqual(["evaluate"]);
  });

  it("gives a new image of the same name none of the records of the one deleted", async () => {
    const { context, plexus, sessions } = store();
    const call: ImageCall = { tool: "test_run", started: new Date().toISOString(), running: true };
    recordUse(context, "dev", { id: "one", created: true }, call);
    fs.rmSync(path.join(plexus, "sessions"), { recursive: true });
    endCall(context, "dev", "one", call, "failed");
    expect(await sessions()).toBeUndefined();
    recordUse(context, "dev", { id: "one" });
    expect((await sessions())?.[0]).not.toHaveProperty("created");
    expect((await sessions())?.[0]).not.toHaveProperty("calls");
  });

  it("gives a session served by several the pid of a server that runs a call, else of the latest used", async () => {
    const { clock, write, sessions } = store();
    const at = (ms: number) => new Date(ms).toISOString();
    const record = (pid: number, ago: number, running: boolean) => {
      const time = at(clock.now - ago);
      const calls = JSON.stringify([{ tool: "test_run", started: time, ...(running ? { running } : { ended: time }) }]);
      write(`${pid}.properties`, `id=one\nfirst=${time}\nlast=${time}\npid=${pid}\ncalls=${calls}\n`);
    };
    record(process.pid, 1_000, false);
    record(process.ppid, 2_000, false);
    expect((await sessions())?.[0].pid).toBe(process.pid);
    record(process.ppid, 2_000, true);
    expect((await sessions())?.[0].pid).toBe(process.ppid);
  });

  it("keeps the twenty latest calls, and those that still run", async () => {
    const { context, clock, sessions } = store();
    const made = (tool: string): ImageCall => ({ tool, started: new Date(clock.now).toISOString(), running: true });
    recordUse(context, "dev", { id: "one" }, made("test_run"));
    for (let each = 1; each <= 25; each += 1) {
      clock.now += 1_000;
      const call = made(`call_${each}`);
      recordUse(context, "dev", { id: "one" }, call);
      endCall(context, "dev", "one", call, "answered");
    }
    const tools = (await sessions())?.[0].calls?.map(({ tool }) => tool);
    expect(tools).toHaveLength(21);
    expect(tools?.[0]).toBe("call_25");
    expect(tools?.slice(-2)).toEqual(["call_6", "test_run"]);
  });

  it("says once each call of a session that several servers served, and none running of a server that died", async () => {
    const { context, clock, write, sessions } = store();
    const at = (ms: number) => new Date(ms).toISOString();
    const record = (name: string, tool: string, ago: number, pid: number) => {
      const started = at(clock.now - ago);
      const calls = JSON.stringify([{ tool, started, running: true }]);
      write(`${name}.properties`, `id=one\nfirst=${started}\nlast=${started}\npid=${pid}\ncalls=${calls}\n`);
      return { tool, started };
    };
    const lives = record("lives", "test_run", 1_000, process.ppid);
    const died = record("died", "evaluate", 2_000, 2 ** 30);
    const own: ImageCall = { tool: "method_get", started: at(clock.now), running: true };
    recordUse(context, "dev", { id: "one" }, own);
    expect((await sessions())?.[0].calls).toEqual([own, { ...lives, running: true }, died]);
  });

  it("takes any name of a tool, and leaves out what is no call", async () => {
    const { context, write, sessions } = store();
    const started = new Date().toISOString();
    recordUse(context, "dev", { id: "odd" }, { tool: 'a=b\n"c"', started, running: true });
    const record = (id: string, calls: string) =>
      write(`${id}.properties`, `id=${id}\nfirst=${started}\nlast=${started}\ncalls=${calls}\n`);
    record("cut", '[{"tool":"test_r');
    record("none", JSON.stringify([null, { tool: "x" }, { tool: 1, started }, { tool: "y", started: "then" }]));
    const calls = new Map((await sessions())?.map((session) => [session.id, session.calls]));
    expect(calls).toEqual(
      new Map([
        ["odd", [{ tool: 'a=b\n"c"', started, running: true }]],
        ["cut", undefined],
        ["none", undefined],
      ]),
    );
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
