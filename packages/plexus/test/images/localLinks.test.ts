import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { linksRoot } from "../../src/home.js";
import { deleteImage } from "../../src/images/delete.js";
import { create } from "../../src/images/create.js";
import { removeLeftovers } from "../../src/images/leftovers.js";
import { existingLocalLink, localLink } from "../../src/images/localLinks.js";
import { prepareScript, startScript } from "../../src/images/scripts.js";
import type { StartImageInput } from "../../src/launcher/models.js";
import { FakeLauncher, ok, tempHome, testContext, writeLauncherImage } from "../support/fakeLauncher.js";

function setup() {
  const home = tempHome();
  const launcher = new FakeLauncher(home);
  const image = (name: string) => {
    writeLauncherImage(launcher.imageDir(name), name);
    return launcher.imageDir(name);
  };
  return { home, launcher, dir: image("Scope-dev"), image, context: testContext(home, launcher, { scope: "Scope" }) };
}

const real = (file: string) => fs.realpathSync.native(file);
const smalltalk = (file: string) => file.replace(/\\/g, "/");

describe("the link to an image's local directory on Windows", () => {
  it("is short whatever the image's name, and what is cloned through it is in the image's directory", () => {
    const { home, image } = setup();
    const dir = image(`Scope-${"a-long-name".repeat(8)}`);
    const link = localLink(home, dir, "win32")!;
    expect(link.length).toBe(home.length + "/l/01234567".length);
    fs.mkdirSync(path.join(link, "iceberg", "owner"), { recursive: true });
    expect(fs.existsSync(path.join(dir, "pharo-local", "iceberg", "owner"))).toBe(true);
  });

  it("is the same from a run to the next, and each image has its own", () => {
    const { home, dir, image } = setup();
    const link = localLink(home, dir, "win32")!;
    expect(localLink(home, dir, "win32")).toBe(link);
    expect(localLink(home, image("Scope-other"), "win32")).not.toBe(link);
    expect(fs.readdirSync(linksRoot(home))).toHaveLength(2);
  });

  it("is made on Windows only", () => {
    const { home, dir } = setup();
    expect(localLink(home, dir, "linux")).toBeUndefined();
    expect(localLink(home, dir, "darwin")).toBeUndefined();
    expect(fs.existsSync(linksRoot(home))).toBe(false);
    expect(fs.existsSync(path.join(dir, "pharo-local"))).toBe(false);
  });

  it("leads to the image again when it led to a place that is gone", () => {
    const { home, dir } = setup();
    const link = localLink(home, dir, "win32")!;
    fs.unlinkSync(link);
    fs.symlinkSync(path.join(home, "gone"), link, "junction");
    expect(localLink(home, dir, "win32")).toBe(link);
    expect(real(link)).toBe(real(path.join(dir, "pharo-local")));
  });

  it("is not taken from another image, and nothing else in its place is touched", () => {
    const { home, dir, image } = setup();
    const link = localLink(home, dir, "win32")!;
    const other = image("Scope-other");
    fs.mkdirSync(path.join(other, "pharo-local"));
    fs.unlinkSync(link);
    fs.symlinkSync(path.join(other, "pharo-local"), link, "junction");
    expect(localLink(home, dir, "win32")).toBeUndefined();
    expect(existingLocalLink(dir)).toBeUndefined();
    expect(real(link)).toBe(real(path.join(other, "pharo-local")));

    fs.unlinkSync(link);
    fs.mkdirSync(link);
    fs.writeFileSync(path.join(link, "kept"), "");
    expect(localLink(home, dir, "win32")).toBeUndefined();
    expect(fs.readdirSync(link)).toEqual(["kept"]);
  });

  it("goes with the image, and no other does", async () => {
    const { home, dir, image, context } = setup();
    const link = localLink(home, dir, "win32")!;
    fs.mkdirSync(path.join(link, "iceberg"));
    const other = image("Scope-other");
    const kept = localLink(home, other, "win32")!;
    fs.writeFileSync(path.join(kept, "clone"), "");
    await deleteImage(context, "dev");
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readdirSync(linksRoot(home))).toEqual([path.basename(kept)]);
    expect(fs.existsSync(path.join(other, "pharo-local", "clone"))).toBe(true);
  });

  it("goes with a later create when its image was removed by hand", async () => {
    const { home, dir, image } = setup();
    localLink(home, dir, "win32");
    const kept = localLink(home, image("Scope-other"), "win32")!;
    fs.rmSync(dir, { recursive: true });
    await removeLeftovers(home, "win32");
    expect(fs.readdirSync(linksRoot(home))).toEqual([path.basename(kept)]);
  });
});

describe("the scripts of an image with a link", () => {
  const used = "resolvers instVarNamed: 'next' put: linked";
  const unused = "resolvers instVarNamed: 'next' put: resolvers next next";

  it("use it from before a script is filed in, and for a build not after", () => {
    const start = startScript({ localLink: "C:\\it's\\l\\1" });
    expect(start).toContain("'C:/it''s/l/1' asFileReference isDirectory ifTrue:");
    expect(start.indexOf(used)).toBeGreaterThan(0);
    expect(start.indexOf(used)).toBeLessThan(start.indexOf("(dir / 'on-start') exists"));
    expect(startScript()).not.toContain("#localDirectory");

    const more = { script: "/load.st", localLink: "C:\\l\\1" };
    for (const source of [
      prepareScript({ kind: "script", ...more }),
      prepareScript({ kind: "copy", sources: ["/one"], pin: { version: "3.7.0" }, ...more }),
    ]) {
      const order = [used, "'/load.st' asFileReference fileIn.", unused, "snapshot: true"].map((part) => source.indexOf(part));
      expect(order[0]).toBeGreaterThan(0);
      expect([...order].sort((left, right) => left - right)).toEqual(order);
    }
  });

  it("leave a local directory the user sets elsewhere, asking each time and keeping none", () => {
    const start = startScript({ localLink: "C:\\it's\\l\\1" });
    expect(start).toContain(
      "compile: 'localDirectory ^ self class userLocalDirectory = self class defaultLocalDirectory " +
        "ifTrue: [ ''C:/it''''s/l/1'' asFileReference ] ifFalse: [ super localDirectory ]')",
    );
    expect(start).not.toContain("'cache'");
  });

  it("have a copy take the clones a full path names through the link of the image copied", async () => {
    const { home, launcher, dir, context } = setup();
    let script = "";
    launcher.prepareAnswer = (input: StartImageInput) => {
      script = fs.readFileSync(input.script!, "utf8");
      fs.writeFileSync(path.join(path.dirname(input.script!), "prepare-status.properties"), "status=ok\r");
      return ok();
    };
    await create(context, "none", { from: dir });
    expect(script).toContain("links := {  }.");
    const link = localLink(home, dir, "win32")!;
    await create(context, "copy", { from: dir });
    // By the home as given, and by its real path where that is another, as below a directory named in the short 8.3 form.
    const links = [...new Set([link, path.join(real(home), path.relative(home, link))])];
    expect(script).toContain(`links := { ${links.map((each) => `'${smalltalk(each)}' asFileReference`).join(". ")} }.`);
  });
});
