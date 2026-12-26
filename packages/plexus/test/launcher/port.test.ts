import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { plexusHome, storeRoot } from "../../src/home.js";
import { failureMessage, launchLogPaths, launchOutputExcerpt, openLauncherPort } from "../../src/launcher/port.js";
import { homeProfile, homeTemplateSources } from "../../src/launcher/profile.js";
import { tempHome } from "../support/fakeLauncher.js";
import { childPid, installFakeVm, isAlive, writeFakeImage } from "../support/fakeVm.js";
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

describe("what a waited start's VM printed", () => {
  const red = "\u001b[31m";
  const clear = "\u001b[0m";
  const excerpt = (stderr: string, stdout = "") =>
    launchOutputExcerpt({
      ok: false,
      launch: { vmId: "140-x64", vmDirectory: "/vms/140-x64", vmUpdated: false, output: { stdout, stderr } },
    }).join("\n");

  it("is the error Pharo stopped on, not the bottom of its stack", () => {
    const stack = Array.from({ length: 60 }, (_, index) => `SomeClass${index}(SomeSuperclass)>>someSelector:`);
    const text = excerpt(
      `${"A warning of the load.\n".repeat(80)}\n${red}PrimitiveFailed: primitive #createDirectory: in UnixStore failed\n${clear}${stack.join("\n")}\n${clear}`,
      "Loaded half of it",
    );
    expect(text.startsWith("It printed:\nPrimitiveFailed: primitive #createDirectory: in UnixStore failed\nSomeClass0(")).toBe(true);
    expect(text.endsWith(")>>someSelector:\n…")).toBe(true);
    expect(text.length).toBeLessThan(1_050);
  });

  it("is the last error of several", () => {
    expect(excerpt(`${red}Error: first\n${clear}${"x\n".repeat(600)}${red}Error: last\n${clear}Some>>stack\n`)).toBe(
      "It printed:\nError: last\nSome>>stack",
    );
  });

  it("is all of a short error output, as Pharo prints a syntax error in two parts", () => {
    expect(excerpt(`\n${red}Syntax Error on line 1: 'Expression expected'\r=====\r${clear}${red}1: 1 + ] 2\n      _^_\n${clear}`)).toBe(
      "It printed:\nSyntax Error on line 1: 'Expression expected'\n=====\n1: 1 + ] 2\n      _^_",
    );
  });

  // As Pharo prints a warning it resumed, a deprecation among them.
  const warning = `${red}\u001b[33m\n*** Warning: Deprecation: Use another message\n${clear}`;

  it("is no warning the image resumed", () => {
    expect(excerpt(`${warning}Stopped here`, "Loading")).toBe(
      "Its error output ends with:\n*** Warning: Deprecation: Use another message\nStopped here\nIts output ends with:\nLoading",
    );
    expect(excerpt(`${warning.repeat(3)}${red}Error: last\n${clear}Some>>stack\n`)).toBe("It printed:\nError: last\nSome>>stack");
    expect(excerpt(`${red}Error: last\n${clear}${"Some>>stack\n".repeat(200)}${warning}`)).toMatch(/^It printed:\nError: last\nSome>>stack\n/);
  });

  it("is the end of each output without such an error, and nothing without output", () => {
    expect(excerpt(`${"x".repeat(600)}Killed\n`, "Loading")).toMatch(/^Its error output ends with:\n…x+Killed\nIts output ends with:\nLoading$/);
    expect(excerpt("", "")).toBe("");
    expect(launchOutputExcerpt({ ok: false, diagnostic: "There is no image dev." })).toEqual([]);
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

  it("kills a VM it started only while it runs", async () => {
    const { home } = homeWithFakeVm();
    const port = openLauncherPort(home);

    const started = await port.startImage({ image: "dev", detached: true, displayMode: "interactive" });
    const pid = started.launch!.pid!;
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000, interval: 20 });
    // Its exit is told on a later turn of the event loop than the one it ended in.
    await vi.waitFor(
      async () =>
        expect(await port.killProcess({ pid })).toEqual({
          ok: false,
          diagnostic: `No VM of an image of the store has pid ${pid}.`,
        }),
      { timeout: 10_000, interval: 20 },
    );
  }, 15_000);

  it("kills a VM with the process it started, outright once its grace has passed when they ignore the request to stop", async () => {
    const { home, imagePath } = homeWithFakeVm();
    const port = openLauncherPort(home, { killGraceMs: 150, groupGraceMs: 150 });

    const started = await port.startImage({ image: "dev", script: "stubborn", detached: true, displayMode: "interactive" });
    const pid = started.launch!.pid!;
    await vi.waitFor(() => expect(childPid(imagePath)).toBeDefined(), { timeout: 5_000, interval: 20 });
    const child = childPid(imagePath)!;

    expect(await port.killProcess({ pid })).toEqual({ ok: true });
    await vi.waitFor(() => expect([isAlive(pid), isAlive(child)]).toEqual([false, false]), { timeout: 2_000, interval: 20 });
  });

  it.skipIf(process.platform === "win32")("lists no VM that ended since the system listed it", async () => {
    const { home, imagePath } = homeWithFakeVm();
    const port = openLauncherPort(home, { killGraceMs: 150, groupGraceMs: 150 });
    const started = await port.startImage({ image: "dev", script: "stubborn", detached: true, displayMode: "interactive" });
    const pid = started.launch!.pid!;
    try {
      await vi.waitFor(() => expect(childPid(imagePath)).toBeDefined(), { timeout: 5_000, interval: 20 });
      const listed = async () => (await port.listProcesses()).data!.processes.map((vm) => vm.pid);
      expect(await listed()).toContain(pid);

      vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      });
      expect(await listed()).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      process.kill(-pid, "SIGKILL");
    }
  });

  it("leaves a VM that has the pid of one that ran the image named, and is gone", async () => {
    const { home, imagePath } = homeWithFakeVm();
    const theirs = openLauncherPort(home, { killGraceMs: 150, groupGraceMs: 150 });
    const started = await theirs.startImage({ image: "dev", script: "stubborn", detached: true, displayMode: "interactive" });
    const pid = started.launch!.pid!;
    await vi.waitFor(() => expect(childPid(imagePath)).toBeDefined(), { timeout: 5_000, interval: 20 });

    const other = path.join(storeRoot(home), "other", "other.image");
    const port = openLauncherPort(home, { killGraceMs: 150, groupGraceMs: 150 });
    expect(await port.killProcess({ pid, imagePath: other })).toEqual({ ok: true });
    expect(isAlive(pid)).toBe(true);
    expect(await port.killProcess({ pid, imagePath })).toEqual({ ok: true });
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 2_000, interval: 20 });
  }, 15_000);

  it("kills no process that is not a VM of the store's images", async () => {
    expect(await openLauncherPort(tempHome()).killProcess({ pid: process.pid })).toEqual({
      ok: false,
      diagnostic: `No VM of an image of the store has pid ${process.pid}.`,
    });
  });
});

/** A home whose store holds image dev, which the fake VM runs. */
function homeWithFakeVm(): { home: string; imagePath: string } {
  const home = tempHome();
  const directory = path.join(storeRoot(home), "dev");
  const imagePath = path.join(directory, "dev.image");
  writeFakeImage(imagePath);
  fs.writeFileSync(path.join(directory, "dev.changes"), "");
  fs.writeFileSync(path.join(directory, "pharo.version"), "140");
  installFakeVm(path.join(home, "profiles", "vms", "140-x64"));
  return { home, imagePath };
}
