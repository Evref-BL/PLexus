import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { plexusHome, storeRoot } from "../../src/home.js";
import { failureMessage, launchLogPaths, openLauncherPort } from "../../src/launcher/port.js";
import { homeProfile, homeTemplateSources } from "../../src/launcher/profile.js";
import { tempHome } from "../support/fakeLauncher.js";
import { stubDownloads } from "../support/fetchStub.js";
import { zipArchive } from "../support/zip.js";
import { sourcesList } from "../support/sourcesList.js";

describe("the home", () => {
  it("is PLEXUS_HOME, or ~/.plexus", () => {
    expect(plexusHome({ PLEXUS_HOME: "relative/home" })).toBe(path.resolve("relative/home"));
    expect(plexusHome({})).toBe(path.join(os.homedir(), ".plexus"));
  });

  it("keeps the store, the VMs, the catalog and the logs where Pharo Launcher's profile did", () => {
    const home = path.resolve(path.sep, "tmp", "plexus-home");
    const profile = path.join(home, "profiles");
    expect(homeProfile(home)).toEqual({
      imagesDir: storeRoot(home),
      vmsDir: path.join(profile, "vms"),
      templatesDir: path.join(profile, "templates"),
      logsDir: path.join(profile, "logs"),
    });
    expect(storeRoot(home)).toBe(path.join(profile, "images"));
    expect(homeTemplateSources(home)).toBe(path.join(profile, "templates", "sources.list"));
  });
});

describe("a failure's message", () => {
  it("says what went wrong", () => {
    expect(failureMessage({ diagnostic: "Image not found." })).toBe("Image not found.");
    expect(failureMessage({})).toBe("It failed without saying why.");
  });

  it("keeps a VM's log out", () => {
    const message = failureMessage({ diagnostic: "x".repeat(4_000) });
    expect(message.length).toBeLessThan(600);
    expect(message.endsWith("…")).toBe(true);
  });

  it("says how to renew a VM that stopped with its own fatal error", () => {
    const message = failureMessage({
      diagnostic: "The VM exited with code 1.",
      launch: {
        vmId: "140-x64",
        vmDirectory: "/home/me/.plexus/profiles/vms/140-x64",
        vmUpdated: false,
        output: { stdout: "", stderr: "allocateHeap: Could not allocate codeZone\nVM Error Fri Nov 13 10:02:44 2026" },
      },
    });
    expect(message).toBe(
      "The VM exited with code 1.\nThe Pharo VM 140-x64 stopped before its image ran, which a VM older than this system can do."
        + " Remove /home/me/.plexus/profiles/vms/140-x64 and start again: the current VM is installed in its place.",
    );
  });
});

describe("a detached launch", () => {
  it("names the logs the VM writes to", () => {
    expect(
      launchLogPaths({
        ok: true,
        launch: {
          vmId: "140-x64",
          vmDirectory: "/vms/140-x64",
          vmUpdated: false,
          pid: 42,
          logs: { stdout: "/logs/a.out.log", stderr: "/logs/a.err.log" },
        },
      }),
    ).toEqual(["/logs/a.out.log", "/logs/a.err.log"]);
    expect(launchLogPaths({ ok: false })).toEqual([]);
  });
});

describe("a deleted image's logs", () => {
  it("go from the home's logs directory, and no other image's", async () => {
    const home = tempHome();
    const logs = path.join(home, "profiles", "logs");
    fs.mkdirSync(logs, { recursive: true });
    fs.mkdirSync(path.join(storeRoot(home), "shop-kept"), { recursive: true });
    const log = (image: string) => path.join(logs, `2026-11-23T10-00-00-000Z-${image}-launch.out.log`);
    for (const image of ["shop-gone", "shop-kept"]) {
      fs.writeFileSync(log(image), "");
    }

    await openLauncherPort(home).deleteLaunchLogs({ image: "shop-gone" });

    expect(fs.existsSync(log("shop-gone"))).toBe(false);
    expect(fs.existsSync(log("shop-kept"))).toBe(true);
  });
});

describe("the port", () => {
  function homeWithCatalog(): string {
    const home = tempHome();
    fs.mkdirSync(path.dirname(homeTemplateSources(home)), { recursive: true });
    fs.writeFileSync(homeTemplateSources(home), sourcesList);
    return home;
  }

  it("reads the catalog the home keeps, and fetches it only when asked", async () => {
    const home = homeWithCatalog();
    const { requested } = stubDownloads({});

    const kept = await openLauncherPort(home).catalog();
    expect(kept.data?.groups.map((group) => group.name)).toEqual(["Official distributions", "Deprecated distributions"]);
    expect(requested).toEqual([]);

    // A refresh that fails keeps the list the home has.
    const refreshed = await openLauncherPort(home).catalog({ refresh: true });
    expect(refreshed).toEqual(kept);
    expect(requested).toEqual(["https://files.pharo.org/pharo-launcher/sources.list"]);
  });

  it("says why when there is no catalog to read", async () => {
    stubDownloads({});

    expect(await openLauncherPort(tempHome()).catalog()).toEqual({
      ok: false,
      diagnostic: expect.stringContaining("Could not fetch the template catalog: Could not download"),
    });
  });

  it("makes an image from a template of the catalog, staged in the home's tmp", async () => {
    const home = homeWithCatalog();
    stubDownloads({
      "https://files.pharo.org/image/140/latest-64.zip": zipArchive([
        { name: "Pharo.image", content: "image" },
        { name: "Pharo.changes", content: "" },
      ]),
    });

    expect(
      await openLauncherPort(home).createImage({
        image: "dev",
        template: "Pharo 14.0 - 64bit (stable)",
        category: "Official distributions",
      }),
    ).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(storeRoot(home), "dev", "dev.image"), "utf8")).toBe("image");
    expect(fs.readdirSync(path.join(home, "tmp"))).toEqual([]);
  });

  it("says which build of a template's archive it got, and which one the server has now", async () => {
    const home = homeWithCatalog();
    const url = "https://files.pharo.org/image/140/latest-64.zip";
    const template = { template: "Pharo 14.0 - 64bit (stable)", category: "Official distributions" };
    stubDownloads({ [url]: zipArchive([{ name: "Pharo.image", content: "image" }]) }, { [url]: { etag: '"v1"' } });
    const port = openLauncherPort(home);

    expect(await port.createImage({ image: "dev", ...template })).toEqual({ ok: true, data: { build: '"v1"' } });
    expect(await port.templateBuild(template)).toBe('"v1"');
    expect(await port.templateBuild({ ...template, template: "Pharo 99.0 - 64bit" })).toBeUndefined();

    stubDownloads({ [url]: "zip" }, { [url]: { "last-modified": "Thu, 03 Dec 2026 15:48:31 GMT" } });
    expect(await port.templateBuild(template)).toBe("Thu, 03 Dec 2026 15:48:31 GMT");
    stubDownloads({ [url]: 503 });
    expect(await port.templateBuild(template)).toBeUndefined();
  });

  it("fetches the catalog again for a template it lacks", async () => {
    const home = homeWithCatalog();
    const newer = sourcesList.replace("Pharo 14.0 - 64bit (stable)", "Pharo 15.0 - 64bit (stable)");
    stubDownloads({
      "https://files.pharo.org/pharo-launcher/sources.list": newer,
      "https://files.pharo.org/image/140/latest-64.zip": zipArchive([{ name: "Pharo.image", content: "image" }]),
    });

    expect(
      await openLauncherPort(home).createImage({
        image: "dev",
        template: "Pharo 15.0 - 64bit (stable)",
        category: "Official distributions",
      }),
    ).toEqual({ ok: true });
    expect(fs.readFileSync(homeTemplateSources(home), "utf8")).toBe(newer);
  });

  it("names a template the catalog lacks, fetched again", async () => {
    const home = homeWithCatalog();
    const { requested } = stubDownloads({});

    expect(
      await openLauncherPort(home).createImage({ image: "dev", template: "Pharo 99", category: "Official distributions" }),
    ).toEqual({ ok: false, diagnostic: "The catalog has no template Pharo 99 in Official distributions." });
    expect(requested).toEqual(["https://files.pharo.org/pharo-launcher/sources.list"]);
  });

  it.skipIf(process.platform === "win32")("kills a VM it started only while it runs", async () => {
    const home = tempHome();
    const directory = path.join(storeRoot(home), "dev");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "dev.image"), "");
    fs.writeFileSync(path.join(directory, "dev.changes"), "");
    fs.writeFileSync(path.join(directory, "pharo.version"), "140");
    const vm = path.join(home, "profiles", "vms", "140-x64", "pharo");
    fs.mkdirSync(path.dirname(vm), { recursive: true });
    fs.writeFileSync(vm, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const port = openLauncherPort(home);

    const started = await port.startImage({ image: "dev", detached: true, displayMode: "headless" });
    const pid = started.launch!.pid!;
    const deadline = Date.now() + 5_000;
    while (isAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // Its exit is told on the next turns of the event loop.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(await port.killProcess({ pid })).toEqual({
      ok: false,
      diagnostic: `No VM of an image of the store has pid ${pid}.`,
    });
  });

  it("kills no process that is not a VM of the store's images", async () => {
    expect(await openLauncherPort(tempHome()).killProcess({ pid: process.pid })).toEqual({
      ok: false,
      diagnostic: `No VM of an image of the store has pid ${process.pid}.`,
    });
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
