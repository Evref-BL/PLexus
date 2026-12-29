import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ImageRecord } from "../../src/launcher/models.js";
import { ensureVm, imageVmId, slotDirectory, slotVersion, vmExecutable, vmUrl } from "../../src/launcher/vms.js";
import { tempHome } from "../support/fakeLauncher.js";
import { stubDownloads } from "../support/fetchStub.js";
import { zipArchive } from "../support/zip.js";

function image(fields: Partial<ImageRecord>): ImageRecord {
  return { name: "dev", ...fields };
}

describe("a VM's URL", () => {
  it("names the host's system and processor as files.pharo.org does", () => {
    expect(vmUrl("140", "darwin", "arm64")).toBe(
      "https://files.pharo.org/get-files/140/pharo-vm-Darwin-arm64-stable.zip",
    );
    expect(vmUrl("130", "darwin", "x64")).toBe(
      "https://files.pharo.org/get-files/130/pharo-vm-Darwin-x86_64-stable.zip",
    );
    expect(vmUrl("140", "linux", "x64")).toBe("https://files.pharo.org/get-files/140/pharo-vm-Linux-x86_64-stable.zip");
    expect(vmUrl("120", "linux", "arm64")).toBe(
      "https://files.pharo.org/get-files/120/pharo-vm-Linux-aarch64-stable.zip",
    );
    expect(vmUrl("140", "win32", "x64")).toBe(
      "https://files.pharo.org/get-files/140/pharo-vm-Windows-x86_64-stable.zip",
    );
  });

  it("gives Pharo 9 on Windows PharoVM 9.0.22, in a slot of its own, as its stable VM crashes loading code into Spec there", () => {
    const pinned = vmUrl("90", "win32", "x64");
    expect(pinned).toBe(
      "https://files.pharo.org/vm/pharo-spur64-headless/Windows-x86_64/PharoVM-9.0.22-421845e1-Windows-x86_64-bin.zip",
    );
    expect(slotDirectory("90-x64", pinned)).toBe("90-x64-9.0.22");
    const stable = vmUrl("90", "darwin", "arm64");
    expect(stable).toBe("https://files.pharo.org/get-files/90/pharo-vm-Darwin-arm64-stable.zip");
    expect(slotDirectory("90-x64", stable)).toBe("90-x64");
    expect(vmUrl("90", "linux", "x64")).toBe("https://files.pharo.org/get-files/90/pharo-vm-Linux-x86_64-stable.zip");
    expect(vmUrl("100", "win32", "x64")).toBe("https://files.pharo.org/get-files/100/pharo-vm-Windows-x86_64-stable.zip");
  });

  it("is none for a host files.pharo.org has no VM for", () => {
    expect(vmUrl("140", "freebsd", "x64")).toBeUndefined();
    expect(vmUrl("140", "linux", "ia32")).toBeUndefined();
  });
});

describe("the VM an image needs", () => {
  it("is the one its last launch recorded", () => {
    expect(imageVmId(image({ vmId: "130-x64", pharoVersion: "14.0" }))).toBe("130-x64");
  });

  it("is never a path its metadata slips in", () => {
    expect(imageVmId(image({ vmId: "140-x64/../../../victim", pharoVersion: "14.0" }))).toBe("140-x64");
    expect(imageVmId(image({ vmId: "../140-x64" }))).toBeUndefined();
  });

  it("is its Pharo version's", () => {
    expect(imageVmId(image({ pharoVersion: "14.0" }))).toBe("140-x64");
    expect(imageVmId(image({ pharoVersion: "9.0" }))).toBe("90-x64");
  });

  it("is the version its template's URL, else its name, says", () => {
    expect(imageVmId(image({ template: { name: "x", url: "https://files.pharo.org/image/140/latest-64.zip" } }))).toBe(
      "140-x64",
    );
    expect(imageVmId(image({ template: { name: "Moose Suite 13 (stable)" } }))).toBe("130-x64");
    expect(imageVmId(image({ template: { name: "Pharo 12.0 - 64bit" } }))).toBe("120-x64");
    const moose = "https://github.com/moosetechnology/Moose/releases/download";
    expect(imageVmId(image({ template: { name: "Moose Suite 8.0", url: `${moose}/v8.x.x/Moose8-old-stable-Pharo64-8.0.zip` } }))).toBe("80-x64");
    expect(imageVmId(image({ template: { name: "Moose Suite 13 (stable) - Pharo 14", url: `${moose}/v13.x.x/Moose13-stable-Pharo64-14.zip` } }))).toBe("140-x64");
  });

  it("is none for a 32-bit image, or one nothing dates", () => {
    expect(imageVmId(image({ architecture: "32", pharoVersion: "7.0" }))).toBeUndefined();
    expect(imageVmId(image({ architecture: "32", vmId: "100-x86" }))).toBeUndefined();
    expect(imageVmId(image({}))).toBeUndefined();
  });

  it("names its slot's Pharo version", () => {
    expect(slotVersion("140-x64")).toBe("140");
    expect(slotVersion("90-x64")).toBe("90");
    expect(slotVersion("stable")).toBeUndefined();
  });
});

describe("a VM slot", () => {
  it("holds the executable of each system's VM", () => {
    const vms = tempHome();
    const layouts = {
      darwin: ["Pharo.app", "Contents", "MacOS", "Pharo"],
      linux: ["pharo"],
      win32: ["Pharo.exe"],
      nested: ["pharo-vm-Linux", "lib", "pharo"],
    };
    for (const [slot, parts] of Object.entries(layouts)) {
      const file = path.join(vms, slot, ...parts);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "", { mode: 0o755 });
      expect(vmExecutable(path.join(vms, slot)), slot).toBe(file);
    }
    expect(vmExecutable(path.join(vms, "missing"))).toBeUndefined();
  });

  it("is used as it is once it holds a VM, without a download", async () => {
    const vms = tempHome();
    const executable = path.join(vms, "140-x64", "pharo");
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, "", { mode: 0o755 });
    const { requested } = stubDownloads({});

    expect(await ensureVm(vms, "140-x64", path.join(tempHome(), "staging"))).toEqual({
      vmPath: executable,
      vmDirectory: path.join(vms, "140-x64"),
      installed: false,
    });
    expect(requested).toEqual([]);
  });

  it("is filled from files.pharo.org when empty, through a staging directory it removes", async () => {
    const vms = tempHome();
    const staging = path.join(tempHome(), "staging");
    fs.mkdirSync(path.join(vms, "140-x64"), { recursive: true });
    fs.writeFileSync(path.join(vms, "140-x64", "leftover"), "");
    stubDownloads({ [vmUrl("140")!]: zipArchive([{ name: "pharo", content: "#!/bin/sh\n", mode: 0o755 }]) });

    const vm = await ensureVm(vms, "140-x64", staging);

    expect(vm).toEqual({
      vmPath: path.join(vms, "140-x64", "pharo"),
      vmDirectory: path.join(vms, "140-x64"),
      installed: true,
    });
    expect(fs.readdirSync(path.join(vms, "140-x64"))).toEqual(["pharo"]);
    expect(fs.existsSync(staging)).toBe(false);
  });

  it("is left empty when the download holds no VM, and says so", async () => {
    const vms = tempHome();
    const staging = path.join(tempHome(), "staging");
    stubDownloads({ [vmUrl("140")!]: zipArchive([{ name: "README", content: "no VM here" }]) });

    await expect(ensureVm(vms, "140-x64", staging)).rejects.toThrow(`${vmUrl("140")} holds no Pharo executable.`);
    expect(fs.existsSync(path.join(vms, "140-x64"))).toBe(false);
    expect(fs.existsSync(staging)).toBe(false);
  });

  it("says when files.pharo.org has no VM for the version", async () => {
    const vms = tempHome();
    stubDownloads({});

    await expect(ensureVm(vms, "150-x64", path.join(tempHome(), "staging"))).rejects.toThrow(
      `files.pharo.org has no VM of Pharo 15.0 for ${process.platform} on ${process.arch}: ${vmUrl("150")} is not there.`,
    );
  });

  it.skipIf(process.platform === "win32")("is filled again when its VM cannot run", async () => {
    const vms = tempHome();
    const damaged = path.join(vms, "140-x64", "pharo");
    fs.mkdirSync(path.dirname(damaged), { recursive: true });
    fs.writeFileSync(damaged, "", { mode: 0o644 });
    stubDownloads({ [vmUrl("140")!]: zipArchive([{ name: "pharo", content: "#!/bin/sh\n", mode: 0o755 }]) });

    expect((await ensureVm(vms, "140-x64", path.join(tempHome(), "staging"))).installed).toBe(true);
    expect(fs.statSync(damaged).mode & 0o111).not.toBe(0);
  });

  it("is never filled for an image older than Pharo 9.0", async () => {
    const { requested } = stubDownloads({});

    await expect(ensureVm(tempHome(), "80-x64", path.join(tempHome(), "staging"))).rejects.toThrow(
      "PLexus runs no image older than Pharo 9.0, and this one is Pharo 8.0.",
    );
    expect(requested).toEqual([]);
  });

  it("refuses a slot name that is a path", async () => {
    await expect(ensureVm(tempHome(), "140-x64/../../victim", path.join(tempHome(), "staging"))).rejects.toThrow(
      "140-x64/../../victim names no VM slot.",
    );
  });
});
