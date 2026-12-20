import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  pharoVersionText,
  processesOfImages,
  readImageDirectory,
  readImageRecord,
  scanImages,
  whereCommandLineNamesFile,
} from "../../src/launcher/imageStore.js";
import { tempHome } from "../support/fakeLauncher.js";
import { cliMetaInf, guiMetaInf, writeImage } from "../support/launcherImages.js";

const nextStable = "Pharo 14.0 - 64bit (next stable)";
const nextStableUrl = "https://files.pharo.org/image/140/latest-64.zip";

function vmProcess(pid: number, commandLine: string) {
  return { pid, commandLine };
}

function commandLineNamesFile(commandLine: string, filePath: string, platform: NodeJS.Platform): boolean {
  return whereCommandLineNamesFile(commandLine, filePath, platform) >= 0;
}

describe("the store's reader", () => {
  it("reads an image as Pharo Launcher's CLI creates it", () => {
    const imagesDir = tempHome();
    writeImage(imagesDir, "base", {
      metaInf: cliMetaInf(nextStable, nextStableUrl),
      pharoVersion: "140\n",
    });

    const [entry] = scanImages(imagesDir);

    expect(readImageRecord(entry!)).toEqual({
      name: "base",
      pharoVersion: "14.0",
      architecture: "64",
      template: { name: nextStable, url: nextStableUrl },
    });
  });

  it("reads an image as Pharo Launcher's GUI leaves it from its meta-inf.ston", () => {
    const imagesDir = tempHome();
    writeImage(imagesDir, "gui", {
      metaInf: guiMetaInf({
        imageName: "gui",
        pharoVersion: "130",
        architecture: "64",
        templateName: "Pharo 13.0 - 64bit (stable)",
        url: "https://files.pharo.org/image/130/latest-64.zip",
        vmId: "130-x64",
      }),
      pharoVersion: "120",
      format: 6521,
    });

    const image = readImageRecord(scanImages(imagesDir)[0]!);

    expect(image).toMatchObject({
      name: "gui",
      pharoVersion: "13.0",
      architecture: "64",
      vmId: "130-x64",
      // A launch configuration has a #name too: 'Default'.
      template: { name: "Pharo 13.0 - 64bit (stable)" },
    });
  });

  it("takes the VM of the Default launch configuration, as Pharo Launcher launches with it", () => {
    const imagesDir = tempHome();
    const metaInf = guiMetaInf({
      imageName: "gui",
      pharoVersion: "130",
      architecture: "64",
      templateName: "Pharo 13.0 - 64bit (stable)",
      url: "https://files.pharo.org/image/130/latest-64.zip",
      vmId: "130-x64",
    }).replace(
      "#launchConfigurations : OrderedCollection [",
      "#launchConfigurations : OrderedCollection [\n\t\tPhLLaunchConfiguration { #name : 'Debug', #vm : PhLVirtualMachine { #id : '120-x64' } },",
    );
    writeImage(imagesDir, "gui", { metaInf });

    expect(readImageRecord(scanImages(imagesDir)[0]!).vmId).toBe("130-x64");
  });

  it("reads STON's escapes, and the doubled quotes earlier PLexus wrote", () => {
    const imagesDir = tempHome();
    writeImage(imagesDir, "escaped", {
      metaInf: "PhLImage { #originTemplate : PhLRemoteTemplate { #name : 'Ada\\'s \\\\ build', #url : URL [ 'https://x/it''s.zip' ] } }",
    });

    expect(readImageRecord(scanImages(imagesDir)[0]!).template).toEqual({
      name: "Ada's \\ build",
      url: "https://x/it's.zip",
    });
  });

  it("reads the architecture off the header when meta-inf.ston has none", () => {
    const imagesDir = tempHome();
    writeImage(imagesDir, "spur32", { format: 6521 });
    writeImage(imagesDir, "prespur", { format: 6505 });
    writeImage(imagesDir, "unknown", { format: 1234 });

    const images = scanImages(imagesDir).map(readImageRecord);

    expect(images.map((image) => [image.name, image.architecture]).sort()).toEqual([
      ["prespur", "32"],
      ["spur32", "32"],
      ["unknown", undefined],
    ]);
  });

  it("reads the Pharo version off the sources file's name when no file records it, as from get.pharo.org", () => {
    const imagesDir = tempHome();
    const sources = (name: string, file: string) => fs.writeFileSync(path.join(imagesDir, name, file), "");
    writeImage(imagesDir, "zeroconf9");
    sources("zeroconf9", "Pharo9.0-64bit-e1bb0fb.sources");
    writeImage(imagesDir, "zeroconf10");
    sources("zeroconf10", "Pharo10.0-64bit-28169ae.sources");
    writeImage(imagesDir, "recorded", { pharoVersion: "110" });
    sources("recorded", "Pharo9.0-64bit-e1bb0fb.sources");
    writeImage(imagesDir, "two");
    sources("two", "Pharo9.0-64bit-e1bb0fb.sources");
    sources("two", "Pharo10.0-64bit-28169ae.sources");
    writeImage(imagesDir, "other");
    sources("other", "PharoV60.sources");
    sources("other", "notes.sources");

    const images = scanImages(imagesDir).map(readImageRecord);

    expect(images.map((image) => [image.name, image.pharoVersion]).sort()).toEqual([
      ["other", undefined],
      ["recorded", "11.0"],
      ["two", undefined],
      ["zeroconf10", "10.0"],
      ["zeroconf9", "9.0"],
    ]);
  });

  it("writes a Pharo version as Pharo says it", () => {
    expect(pharoVersionText("140")).toBe("14.0");
    expect(pharoVersionText("61")).toBe("6.1");
    expect(pharoVersionText("14.0")).toBe("14.0");
    expect(pharoVersionText(undefined)).toBeUndefined();
  });

  it("takes only a directory holding the image and changes files named after it", () => {
    const imagesDir = tempHome();
    // A hand copy: the files keep the name they were copied from.
    fs.mkdirSync(path.join(imagesDir, "pricing-backup"));
    fs.writeFileSync(path.join(imagesDir, "pricing-backup", "pricing.image"), "");
    fs.writeFileSync(path.join(imagesDir, "pricing-backup", "pricing.changes"), "");
    writeImage(imagesDir, "D", { changes: false });
    const imagePath = writeImage(imagesDir, "MCP14 debug");
    // A hidden directory.
    writeImage(imagesDir, ".tmp-import.copy-1-2-0.tmp");
    fs.writeFileSync(path.join(imagesDir, "loose.image"), "");

    expect(scanImages(imagesDir)).toEqual([
      { name: "MCP14 debug", directory: path.join(imagesDir, "MCP14 debug"), imagePath },
    ]);
    expect(readImageDirectory(imagesDir, "MCP14 debug")?.imagePath).toBe(imagePath);
    expect(readImageDirectory(imagesDir, "D")).toBeUndefined();
    expect(readImageDirectory(imagesDir, "absent")).toBeUndefined();
  });

  it("finds no image in a directory that does not exist", () => {
    expect(scanImages(path.join(tempHome(), "absent"))).toEqual([]);
  });
});

describe("a VM runs an image", () => {
  it("when its command line names the image's file, bounded", () => {
    const image = "/x/images/pricing/pricing.image";

    expect(commandLineNamesFile(`/vm/Pharo ${image}`, image, "linux")).toBe(true);
    expect(commandLineNamesFile(`/vm/Pharo "${image}" eval x`, image, "linux")).toBe(true);
    expect(commandLineNamesFile(`/vm/Pharo '${image}'`, image, "linux")).toBe(true);
    expect(commandLineNamesFile(`${image} --headless`, image, "linux")).toBe(true);
    expect(commandLineNamesFile("/vm/Pharo /x/images/pricing/pricing.image.bak", image, "linux")).toBe(false);
    expect(commandLineNamesFile("/vm/Pharo /y/x/images/pricing/pricing.image", image, "linux")).toBe(false);
    expect(whereCommandLineNamesFile(`/vm/Pharo /y${image} ${image}`, image, "linux")).toBe(
      `/vm/Pharo /y${image} `.length,
    );
  });

  it("on Windows, whatever the case and the slashes", () => {
    expect(
      commandLineNamesFile(
        '"C:\\Pharo\\Pharo.exe" "c:/users/ada/documents/pharo/images/MCP13/mcp13.IMAGE"',
        "C:\\Users\\Ada\\Documents\\Pharo\\images\\MCP13\\MCP13.image",
        "win32",
      ),
    ).toBe(true);
    expect(
      commandLineNamesFile("/vm/Pharo /x/images/MCP13/mcp13.image", "/x/images/MCP13/MCP13.image", "linux"),
    ).toBe(false);
  });

  it("whose name holds a space, which ps prints unquoted", () => {
    const imagesDir = tempHome();
    const imagePath = writeImage(imagesDir, "MCP debug");
    const images = scanImages(imagesDir);

    const running = processesOfImages(
      images,
      [vmProcess(123, `/x/vms/130-x64/Pharo.app/Contents/MacOS/Pharo ${imagePath}`)],
      "darwin",
    );

    expect(running).toEqual([
      {
        pid: 123,
        commandLine: `/x/vms/130-x64/Pharo.app/Contents/MacOS/Pharo ${imagePath}`,
        imagePath,
      },
    ]);
  });

  // The whole path is matched, not the name: `<images>/pricing/pricing.image`
  // is no part of `<images>/pricing-2025/pricing-2025.image`.
  it("only when it is that image, not one whose name starts the same", () => {
    const imagesDir = tempHome();
    writeImage(imagesDir, "pricing");
    const other = writeImage(imagesDir, "pricing-2025");
    const images = scanImages(imagesDir);

    const running = processesOfImages(images, [vmProcess(7, `/vm/Pharo --headless ${other}`)], "linux");

    expect(running.map((vm) => [vm.pid, vm.imagePath])).toEqual([[7, other]]);
  });

  // A VM's own image comes before its script and the script's arguments.
  it("as the first image its command line names, not one a later argument names", () => {
    const imagesDir = tempHome();
    const alpha = writeImage(imagesDir, "alpha");
    const zeta = writeImage(imagesDir, "zeta");
    const images = scanImages(imagesDir);

    const running = processesOfImages(
      images,
      [
        vmProcess(7, `/vms/140-x64/Pharo --headless ${zeta} eval Smalltalk at: #X put: '${alpha}'`),
        vmProcess(8, `/vms/140-x64/Pharo --headless ${alpha} eval ${zeta}`),
      ],
      "linux",
    );

    expect(running.map((vm) => [vm.pid, vm.imagePath])).toEqual([
      [7, zeta],
      [8, alpha],
    ]);
  });

  it("when it names the real path of an images directory given through a link", () => {
    const real = tempHome();
    const linked = path.join(tempHome(), "images");
    fs.symlinkSync(real, linked, "junction");
    writeImage(real, "stuck");
    const images = scanImages(linked);
    const realImage = path.join(fs.realpathSync.native(real), "stuck", "stuck.image");

    const running = processesOfImages(images, [vmProcess(9, `/vm/Pharo ${realImage}`)], process.platform);

    expect(running).toMatchObject([
      { pid: 9, imagePath: path.join(linked, "stuck", "stuck.image") },
    ]);
  });

  it("for none of them when no VM runs or there is no image", () => {
    const imagesDir = tempHome();
    const imagePath = writeImage(imagesDir, "pricing");
    const images = scanImages(imagesDir);

    expect(processesOfImages(images, [], "linux")).toEqual([]);
    expect(processesOfImages([], [vmProcess(7, `/vm/Pharo ${imagePath}`)], "linux")).toEqual([]);
  });
});
