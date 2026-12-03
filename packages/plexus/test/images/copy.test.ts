import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultPharoMcpVersion } from "../../src/config/pharoMcpVersion.js";
import { storeRoot, tmpRoot } from "../../src/home.js";
import { create } from "../../src/images/create.js";
import { readProperties } from "../../src/images/store.js";
import type { StartImageInput } from "../../src/launcher/models.js";
import { FakeLauncher, ok, tempHome, testContext, writeLauncherImage } from "../support/fakeLauncher.js";
import { writeImage } from "../support/launcherImages.js";

function setup() {
  const home = tempHome();
  const launcher = new FakeLauncher(home);
  const context = testContext(home, launcher, { scope: "Scope" });
  return { home, launcher, context };
}

/** A Pharo Launcher image outside the store, with a clone in its directory and a record of PLexus's from elsewhere. */
function launcherImage(name = "Work"): string {
  const dir = path.join(tempHome(), "Pharo", "images", name);
  writeLauncherImage(dir, name);
  fs.mkdirSync(path.join(dir, "pharo-local", "iceberg", "owner", "repo"), { recursive: true });
  fs.writeFileSync(path.join(dir, "pharo-local", "iceberg", "owner", "repo", "README.md"), "clone");
  fs.mkdirSync(path.join(dir, "plexus"));
  fs.writeFileSync(path.join(dir, "plexus", "endpoint.properties"), "port=1\n");
  return dir;
}

/** Every file under a directory with its content: what a copy must leave as it was. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (at: string) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const file = path.join(at, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else {
        files[path.relative(dir, file)] = fs.readFileSync(file, "utf8");
      }
    }
  };
  walk(dir);
  return files;
}

function listing(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** A preparation that answers as the image would, and keeps the script it was given. */
function preparing(launcher: FakeLauncher, status: string): { script: () => string; building: () => unknown } {
  let script = "";
  let building: unknown;
  launcher.prepareAnswer = (input: StartImageInput) => {
    const plexus = path.dirname(input.script!);
    script = fs.readFileSync(input.script!, "utf8");
    building = JSON.parse(fs.readFileSync(path.join(plexus, "building"), "utf8"));
    fs.writeFileSync(path.join(plexus, "prepare-status.properties"), `status=ok\r${status}`);
    return ok();
  };
  return { script: () => script, building: () => building };
}

describe("create from another image", () => {
  it("copies a Launcher image's directory under the new name, makes it its own in the store, and leaves the image copied as it was", async () => {
    const { home, launcher, context } = setup();
    const source = launcherImage();
    const before = snapshot(source);
    const prepared = preparing(launcher, "telemetry=off\rmcp.loaded=false\rmcp.version=4.3.0\r");

    const created = await create(context, "work", { from: source });

    const dir = path.join(storeRoot(home), "Scope-work");
    expect(listing(dir)).toEqual([
      "Pharo14.0-64bit.sources",
      "Scope-work.changes",
      "Scope-work.image",
      "meta-inf.ston",
      "pharo-local",
      "pharo.version",
      "plexus",
    ]);
    expect(fs.readFileSync(path.join(dir, "pharo-local", "iceberg", "owner", "repo", "README.md"), "utf8")).toBe("clone");
    expect(listing(path.join(dir, "plexus"))).toEqual(["created.properties"]);
    expect(prepared.building()).toEqual({ pid: process.pid, at: new Date(context.now()).toISOString() });
    expect(launcher.called("startImage")).toEqual([
      expect.objectContaining({ image: "Scope-work", script: path.join(dir, "plexus", "prepare.st"), detached: false }),
    ]);
    expect(launcher.called("createImage")).toEqual([]);
    expect(created).toMatchObject({
      name: "work",
      state: "stopped",
      from: path.join(source, "Work.image"),
      template: "Pharo 14.0 - 64bit",
      pharoVersion: "14.0",
      mcp: { source: "image", version: "4.3.0" },
      fromBase: false,
    });
    expect(created).not.toHaveProperty("sourceRunning");
    expect(readProperties(path.join(dir, "plexus", "created.properties"))).toMatchObject({
      from: path.join(source, "Work.image"),
      mcp: "image:4.3.0",
    });
    expect(snapshot(source)).toEqual(before);
    expect(listing(tmpRoot(home))).toEqual([]);
  });

  it("makes the clones in the directory copied the copy's, forgets those elsewhere, and loads MCP only into an image without it", async () => {
    const { launcher, context } = setup();
    const source = launcherImage();
    const prepared = preparing(launcher, "mcp.loaded=false\r");

    await create(context, "work", { from: source });

    const script = prepared.script();
    const order = [
      "shareRepositoriesBetweenImages: false",
      `sources := { '${source.replace(/\\/g, "/")}' asFileReference`,
      "each location: (here resolve: (location relativeTo: copied))",
      "(here contains: location) ifFalse: [ class registry remove: each ifAbsent: [ ] ]",
      "(Smalltalk globals includesKey: #MCP) ifFalse: [",
      `commitish: 'v${defaultPharoMcpVersion}'`,
      "loaded := true ].",
      "nextPutAll: 'mcp.loaded='",
      "Smalltalk snapshot: true andQuit: true",
    ].map((part) => script.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it("records the pinned MCP it loaded into an image that had none", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "telemetry=off\rmcp.loaded=true\r");

    const created = await create(context, "work", { from: launcherImage() });

    expect(created.mcp).toEqual({ source: "pin", version: defaultPharoMcpVersion });
    expect(created.telemetry).toEqual({ on: false, reason: "not-asked" });
    expect(readProperties(path.join(storeRoot(home), "Scope-work", "plexus", "created.properties"))?.mcp).toBe(
      `pin:${defaultPharoMcpVersion}`,
    );
  });

  it("takes the image file as well as its directory, and an image of this scope by its name", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\rmcp.version=4.9.0\r");
    const source = launcherImage();

    const byFile = await create(context, "by-file", { from: path.join(source, "Work.image") });
    expect(byFile.from).toBe(path.join(source, "Work.image"));

    const own = path.join(storeRoot(home), "Scope-dev");
    writeLauncherImage(own, "Scope-dev");
    fs.mkdirSync(path.join(own, "plexus"));
    fs.writeFileSync(path.join(own, "plexus", "created.properties"), "template=Moose Suite 13\ncategory=Moose\nmcp=pin:4.9.0\n");
    const byName = await create(context, "dev-fork", { from: "dev" });
    expect(byName.from).toBe(path.join(own, "Scope-dev.image"));
    expect(listing(path.join(storeRoot(home), "Scope-dev-fork"))).toContain("Scope-dev-fork.image");
    expect(readProperties(path.join(storeRoot(home), "Scope-dev-fork", "plexus", "created.properties"))).toMatchObject({
      template: "Moose Suite 13",
      category: "Moose",
    });
  });

  it("copies the image named after its directory, or the one given, and leaves the others there out", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    const source = launcherImage();
    fs.writeFileSync(path.join(source, "Work-before-upgrade.image"), "older");
    fs.writeFileSync(path.join(source, "Work-before-upgrade.changes"), "older");

    const byDir = await create(context, "work", { from: source });
    expect(byDir.from).toBe(path.join(source, "Work.image"));
    expect(listing(path.join(storeRoot(home), "Scope-work")).filter((name) => name.includes("before"))).toEqual([]);

    const byFile = await create(context, "older", { from: path.join(source, "Work-before-upgrade.image") });
    const dir = path.join(storeRoot(home), "Scope-older");
    expect(byFile.from).toBe(path.join(source, "Work-before-upgrade.image"));
    expect(fs.readFileSync(path.join(dir, "Scope-older.image"), "utf8")).toBe("older");
    expect(listing(dir).filter((name) => name.startsWith("Work"))).toEqual([]);
  });

  it("says when a VM runs the image copied, which it only looks at", async () => {
    const { launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    const source = launcherImage();
    launcher.runningFiles.add(path.join(source, "Work.image"));

    const created = await create(context, "work", { from: source });

    expect(created.sourceRunning).toBe(true);
    expect(launcher.called("runsImageFile")).toEqual([path.join(source, "Work.image")]);
    expect(launcher.called("killProcess")).toEqual([]);
  });

  it("refuses an image it cannot copy before copying anything", async () => {
    const { home, launcher, context } = setup();
    const elsewhere = tempHome();
    const two = path.join(elsewhere, "two");
    writeLauncherImage(two, "a");
    fs.writeFileSync(path.join(two, "b.image"), "image");
    writeImage(elsewhere, "bits32", { pharoVersion: "140", format: 6521 });
    writeImage(elsewhere, "pharo9", { pharoVersion: "90" });
    writeImage(elsewhere, "unknown", {});
    fs.writeFileSync(path.join(home, "stray.image"), "image");

    const refusals: Array<[string, string, RegExp]> = [
      [two, "invalid-arguments", /holds several images, a\.image and b\.image, and none is named after it/],
      [path.join(elsewhere, "bits32"), "invalid-arguments", /32-bit/],
      [path.join(elsewhere, "pharo9"), "invalid-arguments", /Pharo 9\.0, and MCP loads on Pharo 10 and later/],
      [path.join(elsewhere, "unknown"), "invalid-arguments", /gives its Pharo version/],
      [path.join(elsewhere, "nowhere"), "no-such-image", /There is no image at/],
      [home, "invalid-arguments", /holds PLexus's own/],
    ];
    for (const [from, code, message] of refusals) {
      await expect(create(context, "copy", { from })).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
    }
    await expect(create(context, "copy", { from: two, template: "Pharo 14.0 - 64bit" })).rejects.toMatchObject({
      code: "invalid-arguments",
    });
    expect(launcher.called("startImage")).toEqual([]);
    expect(listing(storeRoot(home))).toEqual([]);
  });

  it("removes the copy when its preparation fails, and leaves the image copied as it was", async () => {
    const { home, launcher, context } = setup();
    const source = launcherImage();
    const before = snapshot(source);
    launcher.prepareAnswer = (input) => {
      fs.writeFileSync(path.join(path.dirname(input.script!), "prepare-status.properties"), "status=failed\rmessage=No MCP for you\r");
      return ok();
    };

    await expect(create(context, "work", { from: source })).rejects.toMatchObject({
      code: "create-failed",
      message: expect.stringContaining("No MCP for you"),
    });
    expect(listing(storeRoot(home))).toEqual([]);
    expect(snapshot(source)).toEqual(before);
  });
});
