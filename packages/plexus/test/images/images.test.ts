import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FakeLauncher, imagesWith, tempHome, writeEndpoint, writeLauncherImage } from "../support/fakeLauncher.js";

describe("Images", () => {
  it("answers an image's endpoint only while a VM runs it and wrote one", async () => {
    const home = tempHome();
    const launcher = new FakeLauncher(home);
    const dir = launcher.imageDir("Scope-dev");
    writeLauncherImage(dir, "Scope-dev");
    const images = imagesWith({ home, scope: "Scope", launcher });

    await expect(images.endpoint("dev")).rejects.toMatchObject({
      code: "not-running",
      message: "Image dev is not running. Start it with image_start; it starts as it was last saved.",
    });

    const vm = launcher.run(path.join(dir, "Scope-dev.image"), { script: path.join(dir, "plexus", "start.st") });
    await expect(images.endpoint("dev")).rejects.toMatchObject({
      code: "starting",
      message: `Image dev is starting as pid ${vm.pid}: its MCP server does not answer yet. Call it again once image_list shows it running.`,
      details: { pids: [vm.pid] },
    });

    writeEndpoint(dir, { port: 7001, pid: vm.pid });
    expect(await images.endpoint("dev")).toEqual({ url: "http://127.0.0.1:7001/", pid: vm.pid });
    await expect(images.endpoint("other")).rejects.toMatchObject({
      code: "no-such-image",
      message: "There is no image other. image_list names the images there are; image_create makes one.",
    });
  });

  it("reads the commits an image's start wrote, and nothing else of the file", () => {
    const home = tempHome();
    const launcher = new FakeLauncher(home);
    const dir = launcher.imageDir("Scope-dev");
    writeLauncherImage(dir, "Scope-dev");
    const images = imagesWith({ home, scope: "Scope", launcher });
    expect(images.commits("dev")).toEqual([]);

    const [first, second] = ["a".repeat(40), "0123456789".repeat(4)];
    fs.mkdirSync(path.join(dir, "plexus"));
    fs.writeFileSync(path.join(dir, "plexus", "commits"), `${first}\rnil\r--all\r${second}\r`);
    expect(images.commits("dev")).toEqual([first, second]);
  });

  it("creates, lists, stops and deletes through one scope", async () => {
    const home = tempHome();
    const launcher = new FakeLauncher(home);
    const images = imagesWith({ home, scope: "Scope", launcher });

    await images.create("dev", { template: "Pharo 14.0 - 64bit" });
    expect((await images.list()).map((image) => [image.name, path.basename(image.path)])).toEqual([["dev", "Scope-dev.image"]]);
    expect(await imagesWith({ home, scope: "Other", launcher }).list()).toEqual([]);

    launcher.run(path.join(launcher.imageDir("Scope-dev"), "Scope-dev.image"));
    await expect(images.delete("dev")).rejects.toMatchObject({ code: "image-running" });
    expect((await images.stop("dev")).killed).toHaveLength(1);
    expect(await images.delete("dev")).toEqual({ name: "dev" });
    expect(await images.list()).toEqual([]);
  });

  it("reaches the images of the scope it replaced, and makes its own in its own", async () => {
    const home = tempHome();
    const launcher = new FakeLauncher(home);
    for (const disk of ["shop-dev", "shop-old", "shop.0123abcd-dev", "shop.89abcdef-theirs"]) {
      writeLauncherImage(launcher.imageDir(disk), disk);
    }
    const ours = imagesWith({ home, scope: "shop.0123abcd", earlierScope: "shop", launcher });
    const theirs = imagesWith({ home, scope: "shop.89abcdef", earlierScope: "shop", launcher });
    const files = async (images: typeof ours) =>
      (await images.list()).map((image) => [image.name, path.basename(image.path)]);

    // An image of this scope hides the earlier scope's of the same name.
    expect(await files(ours)).toEqual([
      ["dev", "shop.0123abcd-dev.image"],
      ["old", "shop-old.image"],
    ]);
    expect(await files(theirs)).toEqual([
      ["dev", "shop-dev.image"],
      ["old", "shop-old.image"],
      ["theirs", "shop.89abcdef-theirs.image"],
    ]);

    // What is made from now on is one project's only.
    await ours.create("new", { template: "Pharo 14.0 - 64bit" });
    expect(await files(ours)).toContainEqual(["new", "shop.0123abcd-new.image"]);
    expect((await files(theirs)).map(([name]) => name)).not.toContain("new");
    await expect(theirs.create("old", { template: "Pharo 14.0 - 64bit" })).rejects.toMatchObject({ code: "image-exists" });

    // An earlier image is started, stopped and deleted by its name.
    const vm = launcher.run(path.join(launcher.imageDir("shop-old"), "shop-old.image"));
    writeEndpoint(launcher.imageDir("shop-old"), { port: 7002, pid: vm.pid });
    expect((await ours.list("old"))[0]).toMatchObject({ name: "old", state: "running" });
    expect(await ours.endpoint("old")).toEqual({ url: "http://127.0.0.1:7002/", pid: vm.pid });
    expect((await ours.stop("old")).killed).toHaveLength(1);
    expect(await ours.delete("old")).toEqual({ name: "old" });
    expect((await files(theirs)).map(([name]) => name)).toEqual(["dev", "theirs"]);
  });
});
