import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { plexusHome, storeRoot } from "../../src/home.js";
import type { StartImageResult } from "../../src/launcher/models.js";
import { launcherFailureMessage, launchLogPaths, openLauncherPort } from "../../src/launcher/port.js";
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

describe("launcher failures", () => {
  it("say what went wrong, and what to do", () => {
    expect(launcherFailureMessage({ ok: false, diagnostic: "Image not found.", action: "Create it first." })).toBe(
      "Image not found. Create it first.",
    );
    expect(launcherFailureMessage({ ok: false })).toBe("The launcher failed without saying why.");
  });

  it("keep a VM's log out of the message", () => {
    const message = launcherFailureMessage({ ok: false, diagnostic: "x".repeat(4_000) });
    expect(message.length).toBeLessThan(600);
    expect(message.endsWith("…")).toBe(true);
  });
});

describe("a waited launch whose VM cannot run an image", () => {
  // What the launcher answers for a waited launch, as preparing an image makes
  // one: its report of the VM it ran, with what that VM wrote.
  async function failedLaunch(options: {
    stderr: string;
    reported: boolean;
    vmUpdated?: boolean;
  }): Promise<StartImageResult> {
    return {
      ok: false,
      diagnostic: "The VM exited with code 1.",
      ...(options.reported
        ? {
            launch: {
              imagePath: "/home/me/.plexus/profiles/images/plexus-build-1/plexus-build-1.image",
              displayMode: "headless" as const,
              vmPath: "/home/me/.plexus/profiles/vms/140-x64/Pharo.app/Contents/MacOS/Pharo",
              vmId: "140-x64",
              vmDirectory: "/home/me/.plexus/profiles/vms/140-x64",
              vmUpdated: options.vmUpdated ?? false,
              output: { stdout: "", stderr: options.stderr },
            },
          }
        : {}),
    };
  }
  const staleVm = "allocateHeap: Could not allocate codeZone in the expected place\nVM Error Fri Nov 13 10:02:44 2026";

  it("says how to renew the VM", async () => {
    const message = launcherFailureMessage(await failedLaunch({ stderr: staleVm, reported: true }));
    expect(message).toContain("The VM exited with code 1.");
    expect(message).toContain("Remove /home/me/.plexus/profiles/vms/140-x64 and start again");
  });

  it("needs the launcher's report of the launch, which names the VM", async () => {
    const message = launcherFailureMessage(await failedLaunch({ stderr: staleVm, reported: false }));
    expect(message).not.toContain("Remove");
  });

  it("says renewing will not help when the launch just installed the VM", async () => {
    const message = launcherFailureMessage(
      await failedLaunch({ stderr: staleVm, reported: true, vmUpdated: true }),
    );
    expect(message).toContain("was installed by this launch, so it is the current one");
    expect(message).not.toContain("Remove");
  });

  it("says nothing more when the image failed rather than its VM", async () => {
    const message = launcherFailureMessage(
      await failedLaunch({ stderr: "Error: the script failed", reported: true }),
    );
    expect(message).not.toContain("Remove");
  });
});

describe("a detached launch", () => {
  it("names the logs the VM writes to", () => {
    expect(
      launchLogPaths({
        ok: true,
        launch: {
          imagePath: "/images/a/a.image",
          displayMode: "headless",
          vmPath: "/vms/140-x64/Pharo",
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
    expect(kept.data?.catalog.groups.map((group) => group.name)).toEqual([
      "Official distributions",
      "Deprecated distributions",
    ]);
    expect(requested).toEqual([]);

    const refreshed = await openLauncherPort(home).catalog({ refresh: true });
    expect(refreshed.ok).toBe(true);
    expect(refreshed.data?.kept).toContain("it answered 404");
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

  it("names a template the catalog lacks", async () => {
    const home = homeWithCatalog();

    expect(
      await openLauncherPort(home).createImage({ image: "dev", template: "Pharo 99", category: "Official distributions" }),
    ).toEqual({ ok: false, diagnostic: "The catalog has no template Pharo 99 in Official distributions." });
  });

  it("kills no process that is not a VM of the store's images", async () => {
    expect(await openLauncherPort(tempHome()).killProcess({ pid: process.pid })).toEqual({
      ok: false,
      diagnostic: `No VM of an image of the store has pid ${process.pid}.`,
    });
  });
});
