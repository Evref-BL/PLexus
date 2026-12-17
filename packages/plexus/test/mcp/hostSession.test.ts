import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SessionUses } from "../../src/mcp/hostSession.js";
import { FakeLauncher, imagesWith, tempHome, writeLauncherImage } from "../support/fakeLauncher.js";

describe("the sessions of a server", () => {
  it("are recorded with the images they use, until the server closes", async () => {
    const home = tempHome();
    const launcher = new FakeLauncher(home);
    for (const name of ["dev", "other"]) {
      writeLauncherImage(launcher.imageDir(name), name);
    }
    const images = imagesWith({ home, launcher });
    fs.mkdirSync(path.join(launcher.imageDir("dev"), "plexus"));
    const pids = async () => (await images.list()).map(({ name, sessions }) => [name, sessions?.map(({ id, pid }) => [id, pid])]);

    const uses = new SessionUses({});
    uses.call("class_search").used(images, "dev", { id: "one" });
    uses.call("class_search").used(images, "dev", { id: "two" });
    expect(await pids()).toEqual([
      ["dev", expect.arrayContaining([["one", process.pid], ["two", process.pid]])],
      ["other", undefined],
    ]);
    uses.end();
    expect(await pids()).toEqual([
      ["dev", expect.arrayContaining([["one", undefined], ["two", undefined]])],
      ["other", undefined],
    ]);
  });

  it("say of each call when it was made, and when it was answered, once for each image", async () => {
    const home = tempHome();
    const launcher = new FakeLauncher(home);
    writeLauncherImage(launcher.imageDir("dev"), "dev");
    fs.mkdirSync(path.join(launcher.imageDir("dev"), "plexus"));
    const images = imagesWith({ home, launcher });
    const calls = async () => (await images.list("dev"))[0].sessions?.[0].calls;

    const call = new SessionUses({}).call("image_create");
    const time = expect.stringMatching(/^\d{4}-.*Z$/);
    call.used(images, "dev", { id: "one", created: true });
    call.used(images, "dev", { id: "one", started: true });
    expect(await calls()).toEqual([{ tool: "image_create", started: time, running: true }]);
    call.ended("answered");
    expect(await calls()).toEqual([{ tool: "image_create", started: time, ended: time }]);
  });

  it("are named by their host, else by the server, whatever else a call's _meta holds", () => {
    const uses = new SessionUses({ CLAUDE_CODE_SESSION_ID: " claude " });
    const claude = { name: "claude-code", version: "2" };
    const own = uses.idOf(undefined, undefined);
    expect(uses.idOf(claude, { "claudecode/toolUseId": "t" })).toBe("claude");
    expect(uses.idOf({ name: "codex-mcp-client", version: "0" }, { threadId: "thread" })).toBe("thread");
    for (const meta of [null, "x", { threadId: " " }, { threadId: 1, "x-codex-turn-metadata": "x" }]) {
      expect(uses.idOf({ name: "other", version: "1" }, meta)).toBe(own);
    }
  });
});
