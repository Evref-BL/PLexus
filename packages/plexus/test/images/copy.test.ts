import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultPharoMcpVersion } from "../../src/config/pharoMcpVersion.js";
import { storeRoot, tmpRoot } from "../../src/home.js";
import { create } from "../../src/images/create.js";
import { readProperties } from "../../src/images/store.js";
import { readImageRecord } from "../../src/launcher/imageStore.js";
import type { StartImageInput } from "../../src/launcher/models.js";
import { failed, FakeLauncher, ok, tempHome, testContext, writeLauncherImage } from "../support/fakeLauncher.js";
import { writeImage } from "../support/launcherImages.js";
import { removalsFail } from "../support/removals.js";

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

/** Links to a file: a hard link where Windows keeps symbolic links to files for administrators. Links to directories are junctions there. */
function linkFile(target: string, link: string): void {
  try {
    fs.symlinkSync(target, link);
  } catch {
    fs.linkSync(target, link);
  }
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

  it("gives its preparation the directory copied, as given and as its real path, and the checkout attached once started", async () => {
    const { launcher, context } = setup();
    const prepared = preparing(launcher, "mcp.loaded=false\r");
    const source = launcherImage();
    const checkout = path.join(tempHome(), "my-project");
    for (const each of ["My-Core", "My-Tests"]) {
      fs.mkdirSync(path.join(checkout, "src", each), { recursive: true });
      fs.writeFileSync(path.join(checkout, "src", each, "package.st"), `Package { #name : '${each}' }`);
    }
    fs.mkdirSync(path.join(checkout, "src", "resources"));
    fs.writeFileSync(path.join(checkout, ".project"), "{\n\t'srcDirectory' : 'src'\n}");
    fs.mkdirSync(path.join(checkout, ".git"));
    fs.writeFileSync(path.join(checkout, ".git", "config"), '[remote "origin"]\n\turl = https://example.org/owner/TheProject.git\n');

    await create(context, "work", { from: source, attaches: checkout });

    expect(prepared.script()).toContain(`sources := { '${source.replace(/\\/g, "/")}' asFileReference`);
    expect(prepared.script()).toContain(`'${fs.realpathSync.native(source).replace(/\\/g, "/")}' asFileReference }`);
    expect(prepared.script()).toContain("each name = 'TheProject'");
    expect(prepared.script()).toContain(`(placeOf value: each) = '${checkout.replace(/\\/g, "/")}' asFileReference`);
    expect(prepared.script()).toContain("packages := #( 'My-Core' 'My-Tests' ).");
  });

  it("names a checkout that git and .project say nothing of by its directory, with the packages at its root", async () => {
    const { launcher, context } = setup();
    const prepared = preparing(launcher, "mcp.loaded=false\r");
    const checkout = path.join(tempHome(), "bare");
    fs.mkdirSync(path.join(checkout, "Bare-Core"), { recursive: true });
    fs.writeFileSync(path.join(checkout, "Bare-Core", "package.st"), "Package { #name : 'Bare-Core' }");

    await create(context, "work", { from: launcherImage(), attaches: checkout });

    expect(prepared.script()).toContain("each name = 'bare'");
    expect(prepared.script()).toContain("packages := #( 'Bare-Core' ).");
  });

  it("answers how many repositories the copy kept whose clone is outside it, as its preparation counted them", async () => {
    const { launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\rrepositories.elsewhere=3\rrepositories.missing=58\r");
    expect((await create(context, "moose", { from: launcherImage("Moose") })).repositories).toEqual({ elsewhere: 3, missing: 58 });

    preparing(launcher, "mcp.loaded=false\r");
    expect(await create(context, "older", { from: launcherImage("Older") })).not.toHaveProperty("repositories");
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

  it("copies a Pharo 9 image, the oldest MCP loads on", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    const elsewhere = tempHome();
    const source = writeImage(elsewhere, "pharo9", { pharoVersion: "90" });

    const created = await create(context, "old", { from: path.dirname(source) });

    expect(created.from).toBe(source);
    expect(listing(path.join(storeRoot(home), "Scope-old"))).toContain("Scope-old.image");
  });

  it("copies an image from get.pharo.org, whose sources file alone names its Pharo version", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    // As get.pharo.org lays it out: Pharo.image in a folder of another name, beside its VM.
    const download = path.join(tempHome(), "download");
    fs.renameSync(path.dirname(writeImage(path.dirname(download), "Pharo")), download);
    fs.writeFileSync(path.join(download, "Pharo9.0-64bit-e1bb0fb.sources"), "");
    fs.mkdirSync(path.join(download, "pharo-vm"));
    fs.writeFileSync(path.join(download, "pharo-vm", "pharo"), "vm");

    const created = await create(context, "plain", { from: download });

    const dir = path.join(storeRoot(home), "Scope-plain");
    expect(created.from).toBe(path.join(download, "Pharo.image"));
    expect(listing(dir)).toContain("Pharo9.0-64bit-e1bb0fb.sources");
    expect(listing(dir)).not.toContain("pharo-vm");
    expect(readImageRecord({ name: "Scope-plain", directory: dir, imagePath: path.join(dir, "Scope-plain.image") }).pharoVersion).toBe("9.0");
  });

  it("refuses an image it cannot copy before copying anything", async () => {
    const { home, launcher, context } = setup();
    const elsewhere = tempHome();
    const two = path.join(elsewhere, "two");
    writeLauncherImage(two, "a");
    fs.writeFileSync(path.join(two, "b.image"), "image");
    writeImage(elsewhere, "bits32", { pharoVersion: "140", format: 6521 });
    writeImage(elsewhere, "pharo8", { pharoVersion: "80" });
    writeImage(elsewhere, "plain8");
    fs.writeFileSync(path.join(elsewhere, "plain8", "Pharo8.0-64bit-6b47e52.sources"), "");
    writeImage(elsewhere, "unknown", {});
    writeImage(elsewhere, "odd", { pharoVersion: "next" });
    const building = path.join(elsewhere, "Building");
    writeLauncherImage(building, "Building");
    fs.mkdirSync(path.join(building, "plexus"));
    fs.writeFileSync(path.join(building, "plexus", "building"), "{}");
    fs.writeFileSync(path.join(home, "stray.image"), "image");
    const homeLink = path.join(elsewhere, "home-link");
    fs.symlinkSync(home, homeLink, "junction");
    const writeVersion = /Writing it into a pharo\.version file beside it, as 130 for Pharo 13, lets it be copied\.$/;

    const refusals: Array<[string, string, RegExp]> = [
      [two, "invalid-arguments", /holds several images, a\.image and b\.image, and none is named after it/],
      [path.join(elsewhere, "bits32"), "invalid-arguments", /32-bit/],
      [path.join(elsewhere, "pharo8"), "invalid-arguments", /Pharo 8\.0, and MCP loads on Pharo 9 and later/],
      [path.join(elsewhere, "plain8"), "invalid-arguments", /Pharo 8\.0, and MCP loads on Pharo 9 and later/],
      [path.join(elsewhere, "unknown"), "invalid-arguments", writeVersion],
      [path.join(elsewhere, "odd"), "invalid-arguments", writeVersion],
      [path.join(elsewhere, "nowhere"), "no-such-image", /There is no image at/],
      [building, "building", /Building\.image cannot be copied: PLexus has not finished creating it\.$/],
      [home, "invalid-arguments", /holds PLexus's own/],
      [homeLink, "invalid-arguments", /holds PLexus's own/],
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

  it("copies a link as what it leads to, so that the copy writes only its own files, and leaves out one leading nowhere", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    const source = launcherImage();
    const outside = tempHome();
    fs.writeFileSync(path.join(outside, "notes.txt"), "the user's");
    fs.mkdirSync(path.join(outside, "shared"));
    fs.writeFileSync(path.join(outside, "shared", "data.txt"), "the user's");
    linkFile(path.join(outside, "notes.txt"), path.join(source, "notes.txt"));
    fs.symlinkSync(path.join(outside, "shared"), path.join(source, "shared"), "junction");
    fs.symlinkSync(path.join(outside, "gone"), path.join(source, "dangling"), "junction");
    const before = snapshot(source);

    await create(context, "work", { from: source });

    const dir = path.join(storeRoot(home), "Scope-work");
    expect(fs.lstatSync(path.join(dir, "notes.txt")).isFile()).toBe(true);
    expect(fs.lstatSync(path.join(dir, "shared")).isDirectory()).toBe(true);
    expect(listing(dir)).not.toContain("dangling");
    fs.writeFileSync(path.join(dir, "notes.txt"), "the copy's");
    fs.writeFileSync(path.join(dir, "shared", "data.txt"), "the copy's");
    expect(fs.readFileSync(path.join(outside, "notes.txt"), "utf8")).toBe("the user's");
    expect(fs.readFileSync(path.join(outside, "shared", "data.txt"), "utf8")).toBe("the user's");
    expect(snapshot(source)).toEqual(before);
  });

  it("finds the image through a link, under ~, and in another case on a disk that ignores it, and records the path given", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    const source = launcherImage();
    const link = path.join(tempHome(), "Work");
    fs.symlinkSync(source, link, "junction");
    const ways: Array<[string, string]> = [[link, path.join(link, "Work.image")]];
    if (process.platform !== "win32") {
      vi.stubEnv("HOME", path.dirname(source));
      ways.push(["~/Work", path.join(source, "Work.image")]);
    }
    if (process.platform !== "linux") {
      ways.push([path.join(path.dirname(source), "work", "WORK.image"), path.join(path.dirname(source), "work", "WORK.image")]);
    }
    try {
      for (const [index, [from, recorded]] of ways.entries()) {
        const created = await create(context, `way-${index}`, { from });
        expect(created.from).toBe(recorded);
        expect(listing(path.join(storeRoot(home), `Scope-way-${index}`))).toContain(`Scope-way-${index}.image`);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("copies only the image's own files from a directory not named after it", async () => {
    const { home, launcher, context } = setup();
    preparing(launcher, "mcp.loaded=false\r");
    const downloads = path.join(tempHome(), "Downloads");
    writeLauncherImage(downloads, "Work");
    fs.mkdirSync(path.join(downloads, "pharo-local", "iceberg"), { recursive: true });
    fs.writeFileSync(path.join(downloads, "holiday.mov"), "large");
    fs.mkdirSync(path.join(downloads, "project"));
    fs.writeFileSync(path.join(downloads, "project", "README.md"), "other");

    await create(context, "work", { from: path.join(downloads, "Work.image") });

    expect(listing(path.join(storeRoot(home), "Scope-work"))).toEqual([
      "Pharo14.0-64bit.sources",
      "Scope-work.changes",
      "Scope-work.image",
      "meta-inf.ston",
      "pharo-local",
      "pharo.version",
      "plexus",
    ]);
  });

  it("makes the copy again without telemetry when loading MCP with its Telemetry group fails", async () => {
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
          ? "status=failed\rmessage=Error: Could not resolve OpenTelemetry\r"
          : "status=ok\rtelemetry=off\rmcp.loaded=true\r",
      );
      if (scripts.length === 2) {
        fs.rmSync(path.join(plexus, "..", "pharo-local", "iceberg", "Evref-BL"), { recursive: true });
      }
      return ok();
    };

    const created = await create(context, "work", { from: source });

    expect(scripts).toHaveLength(2);
    expect(scripts[0]).toContain("load: #( 'default' 'Telemetry' ).");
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

  it("leaves the image another create put in under its name while the copy was made again", async () => {
    const { home, launcher } = setup();
    const context = testContext(home, launcher, { scope: "Scope", telemetry: true });
    const theirs = path.join(storeRoot(home), "Scope-work");
    let prepares = 0;
    launcher.prepareAnswer = (input) => {
      prepares += 1;
      fs.writeFileSync(
        path.join(path.dirname(input.script!), "prepare-status.properties"),
        "status=failed\rmessage=Error: Could not resolve OpenTelemetry\r",
      );
      return ok();
    };
    const rename = fs.renameSync.bind(fs);
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === theirs && prepares === 1 && !fs.existsSync(theirs)) {
        // The other create renames its image in first.
        fs.mkdirSync(path.join(theirs, "plexus"), { recursive: true });
        fs.writeFileSync(path.join(theirs, "plexus", "building"), "theirs");
      }
      rename(from, to);
    }) as typeof fs.renameSync);

    try {
      await expect(create(context, "work", { from: launcherImage() })).rejects.toMatchObject({ code: "image-exists" });
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(path.join(theirs, "plexus", "building"), "utf8")).toBe("theirs");
  });

  it("refuses an image whose preparation refuses it, once, and keeps no copy", async () => {
    const { home, launcher } = setup();
    const context = testContext(home, launcher, { scope: "Scope", telemetry: true });
    const source = launcherImage();
    let prepares = 0;
    launcher.prepareAnswer = (input) => {
      prepares += 1;
      fs.writeFileSync(
        path.join(path.dirname(input.script!), "prepare-status.properties"),
        "status=refused\rmessage=its MCP is older than 2.0.0\r",
      );
      return failed("The VM exited with code 1.");
    };

    const refusal = await create(context, "work", { from: source }).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: "invalid-arguments" });
    expect((refusal as Error).message).toBe(`${path.join(source, "Work.image")} cannot be copied: its MCP is older than 2.0.0.`);
    expect(prepares).toBe(1);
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

  it("says that its VM never reached the script when it was stopped for it", async () => {
    const { launcher, context } = setup();
    launcher.prepareAnswer = () => ({
      ...failed("The VM was stopped after 5 minutes."),
      launch: { vmId: "140-x64", vmDirectory: "140-x64", vmUpdated: false, neverReached: true },
    });
    await expect(create(context, "work", { from: launcherImage() })).rejects.toMatchObject({
      code: "create-failed",
      message: expect.stringContaining(
        "The VM was stopped after 5 minutes.\nIt never reached PLexus's script: an error as the image starts, or code that takes long to load, in your Pharo preferences for instance, can hold it there.",
      ),
    });
    expect(launcher.called("startImage")).toHaveLength(1);
  });

  describe("whose VM crashes as it opens", () => {
    /** Prepares the image on the run given, and ends the others on a crash of the VM. */
    function crashing(launcher: FakeLauncher, { until, exitCode = 0xc0000005, status }: { until: number; exitCode?: number; status?: string }) {
      launcher.prepareAnswer = (input) => {
        const file = path.join(path.dirname(input.script!), "prepare-status.properties");
        if (launcher.called("startImage").length === until) {
          fs.writeFileSync(file, "status=ok\r");
          return ok();
        }
        if (status !== undefined) {
          fs.writeFileSync(file, status);
        }
        const launch = { vmId: "140-x64", vmDirectory: "140-x64", vmUpdated: false, exitCode };
        return { ...failed(`The VM exited with code ${exitCode}.`), launch };
      };
    }

    it("is prepared again on Windows, three times at most", async () => {
      const { launcher, context } = setup();
      crashing(launcher, { until: 3 });
      expect(await create(context, "work", { from: launcherImage() })).toMatchObject({ name: "work" });
      expect(launcher.called("startImage")).toHaveLength(3);

      const other = setup();
      crashing(other.launcher, { until: 5 });
      await expect(create(other.context, "work", { from: launcherImage() })).rejects.toMatchObject({
        code: "create-failed",
        message: expect.stringContaining("Its VM crashed 3 times before it reached PLexus's script, and the image was started again each time."),
      });
      expect(other.launcher.called("startImage")).toHaveLength(4);
    });

    it("is not prepared again once the script ran, or when something else ended the VM", async () => {
      for (const end of [{ status: "status=reached\r" }, { exitCode: 1 }]) {
        const { launcher, context } = setup();
        crashing(launcher, { until: 2, ...end });
        await expect(create(context, "work", { from: launcherImage() })).rejects.toMatchObject({ code: "create-failed" });
        expect(launcher.called("startImage")).toHaveLength(1);
      }
    });
  });

  it("says why the preparation failed when the copy cannot be removed either", async () => {
    const { home, launcher, context } = setup();
    launcher.prepareAnswer = (input) => {
      fs.writeFileSync(path.join(path.dirname(input.script!), "prepare-status.properties"), "status=failed\rmessage=No MCP for you\r");
      return ok();
    };
    const restore = removalsFail(home);

    try {
      await expect(create(context, "work", { from: launcherImage() })).rejects.toMatchObject({
        code: "create-failed",
        message: expect.stringContaining("No MCP for you"),
      });
    } finally {
      restore();
    }
    expect(listing(storeRoot(home))).toEqual(["Scope-work"]);
    expect(fs.readFileSync(path.join(storeRoot(home), "Scope-work", "plexus", "building"), "utf8")).toBe("");
  });
});
