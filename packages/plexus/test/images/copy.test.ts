import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultPharoMcpVersion } from "../../src/config/pharoMcpVersion.js";
import { storeRoot, tmpRoot } from "../../src/home.js";
import { claimContent } from "../../src/images/claims.js";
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
      if (entry.isSymbolicLink()) {
        files[path.relative(dir, file)] = `-> ${fs.readlinkSync(file)}`;
      } else if (entry.isDirectory()) {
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
      "ifTrue: [ each location: target ]",
      "(here contains: location) ifFalse: [ class registry remove: each ifAbsent: [ ] ]",
      "(Smalltalk globals includesKey: #MCP) ifFalse: [",
      `commitish: 'v${defaultPharoMcpVersion}'`,
      "loaded := true.",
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
    // A VM names the file it runs by its real path.
    const real = path.join(fs.realpathSync.native(source), "Work.image");
    launcher.runningFiles.add(real);

    const created = await create(context, "work", { from: source });

    expect(created.sourceRunning).toBe(true);
    expect(launcher.called("runsImageFile")).toEqual([real]);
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

  it("copies a link to a file as that file, keeps a link within the directory, and leaves out one leading outside it", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    const source = launcherImage();
    const outside = tempHome();
    fs.writeFileSync(path.join(outside, "notes.txt"), "the user's");
    fs.mkdirSync(path.join(outside, "shared"));
    fs.symlinkSync(path.join(outside, "notes.txt"), path.join(source, "notes.txt"));
    fs.symlinkSync(path.join(outside, "shared"), path.join(source, "shared"));
    fs.symlinkSync(path.join(source, "pharo-local", "iceberg"), path.join(source, "clones"));
    fs.symlinkSync(path.join(outside, "gone"), path.join(source, "dangling"));
    const before = snapshot(source);

    const created = await create(context, "work", { from: source });

    const dir = path.join(storeRoot(home), "Scope-work");
    expect(fs.lstatSync(path.join(dir, "notes.txt")).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(dir, "notes.txt"), "utf8")).toBe("the user's");
    expect(fs.realpathSync.native(path.join(dir, "clones"))).toBe(fs.realpathSync.native(path.join(dir, "pharo-local", "iceberg")));
    expect(listing(dir)).not.toContain("shared");
    expect(listing(dir)).not.toContain("dangling");
    expect(created.linksLeftOut).toEqual(["dangling", "shared"]);
    fs.writeFileSync(path.join(dir, "notes.txt"), "the copy's");
    expect(fs.readFileSync(path.join(outside, "notes.txt"), "utf8")).toBe("the user's");
    expect(snapshot(source)).toEqual(before);
  });

  it("follows a link to the image, and records the path given", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    const source = launcherImage();
    const link = path.join(tempHome(), "Work");
    fs.symlinkSync(source, link);

    const created = await create(context, "work", { from: link });

    expect(created.from).toBe(path.join(link, "Work.image"));
    expect(listing(path.join(storeRoot(home), "Scope-work"))).toContain("Scope-work.image");
  });

  it.runIf(process.platform !== "win32")("takes a path under ~ as the home directory's", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    const source = launcherImage();
    vi.stubEnv("HOME", path.dirname(source));
    try {
      const created = await create(context, "work", { from: "~/Work" });
      expect(created.from).toBe(path.join(source, "Work.image"));
      expect(listing(path.join(storeRoot(home), "Scope-work"))).toContain("Scope-work.image");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.runIf(process.platform === "darwin" || process.platform === "win32")(
    "finds the image on a disk that ignores case, however the path given spells it",
    async () => {
      const { home, launcher, context } = setup();
      preparing(launcher, "mcp.loaded=false\r");
      const source = launcherImage();

      const byFile = await create(context, "by-file", { from: path.join(source, "WORK.image") });
      expect(listing(path.join(storeRoot(home), "Scope-by-file"))).toContain("Scope-by-file.image");
      expect(byFile.imageFilesOnly).toBeUndefined();
      const byDir = await create(context, "by-dir", { from: path.join(path.dirname(source), "work") });
      expect(listing(path.join(storeRoot(home), "Scope-by-dir"))).toContain("Scope-by-dir.image");
      expect(byDir.imageFilesOnly).toBeUndefined();
    },
  );

  it("copies only the image's own files from a directory not named after it", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    const downloads = path.join(tempHome(), "Downloads");
    writeLauncherImage(downloads, "Work");
    fs.mkdirSync(path.join(downloads, "pharo-local", "iceberg"), { recursive: true });
    fs.writeFileSync(path.join(downloads, "holiday.mov"), "large");
    fs.mkdirSync(path.join(downloads, "project"));
    fs.writeFileSync(path.join(downloads, "project", "README.md"), "other");

    const created = await create(context, "work", { from: path.join(downloads, "Work.image") });

    expect(listing(path.join(storeRoot(home), "Scope-work"))).toEqual([
      "Pharo14.0-64bit.sources",
      "Scope-work.changes",
      "Scope-work.image",
      "meta-inf.ston",
      "pharo-local",
      "pharo.version",
      "plexus",
    ]);
    expect(created.imageFilesOnly).toBe(downloads);
  });

  it("refuses an image PLexus is still creating, or whose create never finished, named by its path", async () => {
    const { launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    const other = path.join(tempHome(), "Other-dev");
    writeLauncherImage(other, "Other-dev");
    fs.mkdirSync(path.join(other, "plexus"));
    fs.writeFileSync(path.join(other, "plexus", "building"), claimContent(context));

    await expect(create(context, "copy", { from: other })).rejects.toMatchObject({
      code: "building",
      message: expect.stringContaining(`${path.join(other, "Other-dev.image")} cannot be copied: PLexus is still creating it.`),
    });
    fs.writeFileSync(path.join(other, "plexus", "building"), JSON.stringify({ pid: process.pid, at: "2020-01-01T00:00:00Z" }));
    await expect(create(context, "copy", { from: other })).rejects.toMatchObject({
      code: "building",
      message: expect.stringContaining("the PLexus create that made it ended before it was done"),
    });
    expect(launcher.called("startImage")).toEqual([]);
  });

  it("says what gives an image without a version it reads one", async () => {
    const { context } = setup();
    const elsewhere = tempHome();
    writeImage(elsewhere, "odd", { pharoVersion: "next" });
    writeImage(elsewhere, "unknown", {});

    for (const name of ["odd", "unknown"]) {
      await expect(create(context, "copy", { from: path.join(elsewhere, name) })).rejects.toMatchObject({
        code: "invalid-arguments",
        message: expect.stringContaining("Writing it into a pharo.version file beside it, as 130 for Pharo 13, lets it be copied."),
      });
    }
  });

  it("refuses a directory holding PLexus's own home, however the path given spells it", async () => {
    const { home, context } = setup();
    const link = path.join(tempHome(), "home-link");
    fs.symlinkSync(home, link);
    fs.writeFileSync(path.join(home, "stray.image"), "image");

    await expect(create(context, "copy", { from: link })).rejects.toMatchObject({
      code: "invalid-arguments",
      message: expect.stringMatching(/holds PLexus's own/),
    });
  });

  it("makes the copy again without telemetry when MCP's Telemetry group fails to load in it", async () => {
    const { home, launcher } = setup();
    const context = testContext(home, launcher, { scope: "Scope", telemetry: true });
    const source = launcherImage();
    const scripts: string[] = [];
    launcher.prepareAnswer = (input) => {
      const plexus = path.dirname(input.script!);
      scripts.push(fs.readFileSync(input.script!, "utf8"));
      // The failed load left a clone behind, which the copy made again must not hold.
      fs.mkdirSync(path.join(plexus, "..", "pharo-local", "iceberg", "Evref-BL", "OpenTelemetry"), { recursive: true });
      fs.writeFileSync(
        path.join(plexus, "prepare-status.properties"),
        scripts.length === 1
          ? "status=failed\rmessage=Error: Could not resolve OpenTelemetry\rphase=telemetry\r"
          : "status=ok\rtelemetry=off\rmcp.loaded=true\r",
      );
      if (scripts.length === 2) {
        fs.rmSync(path.join(plexus, "..", "pharo-local", "iceberg", "Evref-BL"), { recursive: true });
      }
      return ok();
    };

    const created = await create(context, "work", { from: source });

    expect(scripts).toHaveLength(2);
    expect(scripts[0]).toContain("load: #( 'Telemetry' ).");
    expect(scripts[1]).not.toContain("'Telemetry'");
    expect(created.mcp).toEqual({ source: "pin", version: defaultPharoMcpVersion });
    expect(created.telemetry).toEqual({
      on: false,
      reason: "load-failed",
      detail: "Preparing the copy failed: Error: Could not resolve OpenTelemetry",
    });
    expect(readProperties(path.join(storeRoot(home), "Scope-work", "plexus", "created.properties"))?.["telemetry.reason"]).toBe(
      "load-failed",
    );
  });

  it("names the repository attached once started to the copy's preparation", async () => {
    const { launcher, context } = setup();
    const prepared = preparing(launcher, "mcp.loaded=false\r");

    await create(context, "work", { from: launcherImage(), attaches: "my-project" });

    expect(prepared.script()).toContain("each name = 'my-project'");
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
