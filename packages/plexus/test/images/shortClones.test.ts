import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tmpRoot } from "../../src/home.js";
import { removeLeftovers } from "../../src/images/leftovers.js";
import { localLink } from "../../src/images/localLinks.js";
import { prepare } from "../../src/images/prepare.js";
import { prepareScript, type PrepareSource } from "../../src/images/scripts.js";
import { clonesRoot } from "../../src/images/shortClones.js";
import { imageFiles } from "../../src/images/store.js";
import type { StartImageInput } from "../../src/launcher/models.js";
import { FakeLauncher, ok, tempHome, testContext, writeLauncherImage } from "../support/fakeLauncher.js";

const pin: PrepareSource = { kind: "pin", version: "3.7.0" };
const copy: PrepareSource = { kind: "copy", sources: ["/images/one"], pin: { version: "3.7.0" } };
const script: PrepareSource = { kind: "script", script: "/load.st" };

/** What the preparation's script was, and the directory it clones into, as it was while it ran. */
async function prepared(source: PrepareSource, platform: NodeJS.Platform, fails = false) {
  // Longer than the system's temporary directory, which it is in.
  const home = path.join(tempHome(), "home");
  const launcher = new FakeLauncher(home);
  writeLauncherImage(launcher.imageDir("dev"), "dev");
  let ran = { text: "", clonesAt: undefined as string | undefined, existed: false };
  launcher.prepareAnswer = (input: StartImageInput) => {
    const text = fs.readFileSync(input.script!, "utf8");
    const clonesAt = /#SharedRepositoriesLocation put: '([^']+)' asFileReference/.exec(text)?.[1];
    ran = { text, clonesAt, existed: clonesAt !== undefined && fs.existsSync(clonesAt) };
    if (clonesAt !== undefined) {
      fs.mkdirSync(path.join(clonesAt, "owner", "project", ".git"), { recursive: true });
    }
    if (fails) {
      throw new Error("The launcher went away.");
    }
    fs.writeFileSync(path.join(path.dirname(input.script!), "prepare-status.properties"), "status=ok\r");
    return ok();
  };
  const context = testContext(home, launcher);
  const result = await prepare(context, imageFiles(context, "dev"), source, platform).catch((error: unknown) => error);
  return { ...ran, result, link: localLink(home, launcher.imageDir("dev"), platform) };
}

describe("the clones of a load of MCP on Windows", () => {
  it("are made in a directory with a short path, which goes with the load, whatever came of it", async () => {
    for (const source of [pin, copy]) {
      for (const fails of [false, true]) {
        const { clonesAt, existed, result } = await prepared(source, "win32", fails);
        expect(result instanceof Error).toBe(fails);
        expect(path.dirname(path.normalize(clonesAt!))).toBe(path.normalize(os.tmpdir()));
        expect(existed).toBe(true);
        expect(fs.existsSync(clonesAt!)).toBe(false);
      }
    }
  });

  it("stay with the image elsewhere, and those of a script everywhere", async () => {
    expect((await prepared(pin, "linux")).text).toBe(prepareScript(pin));
    for (const source of [script, { ...copy, script: "/load.st" }]) {
      expect((await prepared(source, "linux")).text).toBe(prepareScript(source));
      const { text, clonesAt, link } = await prepared(source, "win32");
      expect(text).toBe(prepareScript({ ...source, localLink: link! }));
      expect(clonesAt).toBeUndefined();
    }
  });

  it("go in the home's own tmp unless the system's has a shorter path", () => {
    const home = path.join("somewhere", "home");
    expect(clonesRoot(home, `${tmpRoot(home)}-longer`)).toBe(tmpRoot(home));
    expect(clonesRoot(home, "t")).toBe("t");
  });

  it("are shared repositories for the time of the load only, and forgotten", () => {
    for (const text of [
      prepareScript({ ...pin, clonesAt: "C:\\t\\it's" }),
      prepareScript({ ...copy, pin: { version: "3.7.0", clonesAt: "C:\\t\\it's" } }),
    ]) {
      const order = [
        "class shareRepositoriesBetweenImages: false",
        "sharedLocation := { class classVarNamed: #SharedRepositoriesLocation }.",
        "class classVarNamed: #SharedRepositoriesLocation put: 'C:/t/it''s' asFileReference.",
        "class shareRepositoriesBetweenImages: true",
        "Metacello new",
        "classVarNamed: #SharedRepositoriesLocation put: sharedLocation first;",
        "'C:/t/it''s' asFileReference } anySatisfy: [ :place | place contains: location ]",
        "Smalltalk snapshot: true andQuit: true",
      ].map((part) => text.indexOf(part));
      expect(order.every((index) => index >= 0), String(order)).toBe(true);
      expect([...order].sort((left, right) => left - right)).toEqual(order);
    }
  });

  it("are removed by a later create when PLexus was killed, and kept while it runs", async () => {
    const dead = path.join(os.tmpdir(), "plexus-2147483646-0a0a0a0a");
    const others = [`plexus-${process.pid}-0b0b0b0b`, "plexus-notes-2147483646-0c0c0c0c"].map((name) =>
      path.join(os.tmpdir(), name),
    );
    try {
      for (const dir of [dead, ...others]) {
        fs.mkdirSync(path.join(dir, "owner"), { recursive: true });
      }
      await removeLeftovers(tempHome(), "win32");
      expect([dead, ...others].map((dir) => fs.existsSync(dir))).toEqual([false, true, true]);
    } finally {
      for (const dir of [dead, ...others]) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
