import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createImageFromTemplate } from "../../src/launcher/create.js";
import { readImageRecord, scanImages } from "../../src/launcher/imageStore.js";
import { tempHome } from "../support/fakeLauncher.js";
import { stubDownloads } from "../support/fetchStub.js";
import { zipArchive, type ZipEntry } from "../support/zip.js";

const pharo = { name: "Pharo 14.0 - 64bit (stable)", url: "https://files.pharo.org/image/140/latest-64.zip" };
const moose = {
  name: "Moose Suite 13 (stable)",
  url: "https://github.com/moosetechnology/Moose/releases/download/continuous/Moose13-x64.zip",
};

// What files.pharo.org's archive holds, at its top.
const pharoArchive: ZipEntry[] = [
  { name: "Pharo14.0-SNAPSHOT-64bit-0a1b2c3.image", content: "image" },
  { name: "Pharo14.0-SNAPSHOT-64bit-0a1b2c3.changes", content: "changes" },
  { name: "Pharo14.0-32bit-0a1b2c3.sources", content: "sources" },
  { name: "pharo.version", content: "140" },
];

function setup(): { imagesDir: string; staging: string } {
  const home = tempHome();
  return { imagesDir: path.join(home, "images"), staging: path.join(home, "tmp", "staging") };
}

describe("an image made from a template", () => {
  it("takes the files of the archive, named as the image", async () => {
    const { imagesDir, staging } = setup();
    stubDownloads({ [pharo.url]: zipArchive(pharoArchive) });

    await createImageFromTemplate(imagesDir, "dev", pharo, staging);

    const directory = path.join(imagesDir, "dev");
    expect(fs.readdirSync(directory).sort()).toEqual([
      "Pharo14.0-32bit-0a1b2c3.sources",
      "dev.changes",
      "dev.image",
      "meta-inf.ston",
      "pharo.version",
    ]);
    expect(fs.readFileSync(path.join(directory, "dev.image"), "utf8")).toBe("image");
    expect(fs.readFileSync(path.join(directory, "dev.changes"), "utf8")).toBe("changes");
    expect(fs.existsSync(staging)).toBe(false);
  });

  it("records its template as Pharo Launcher does, so that the store reads it back", async () => {
    const { imagesDir, staging } = setup();
    stubDownloads({ [pharo.url]: zipArchive(pharoArchive) });

    await createImageFromTemplate(imagesDir, "dev", pharo, staging);

    const [entry] = scanImages(imagesDir);
    expect(readImageRecord(entry)).toMatchObject({
      name: "dev",
      pharoVersion: "14.0",
      template: { name: pharo.name, url: pharo.url },
    });
  });

  it("takes the files from the archive's one folder, past what macOS adds", async () => {
    const { imagesDir, staging } = setup();
    stubDownloads({
      [moose.url]: zipArchive([
        { name: "__MACOSX/" },
        { name: "__MACOSX/._Moose13" },
        { name: "Moose13/" },
        { name: "Moose13/Moose13.image", content: "moose" },
        { name: "Moose13/Moose13.changes", content: "" },
        { name: "Moose13/Pharo13.0-32bit-abc.sources", content: "" },
      ]),
    });

    await createImageFromTemplate(imagesDir, "moose it's", moose, staging);

    const directory = path.join(imagesDir, "moose it's");
    expect(fs.readFileSync(path.join(directory, "moose it's.image"), "utf8")).toBe("moose");
    // No pharo.version in the archive: the template's name gives it, for the VM.
    expect(fs.readFileSync(path.join(directory, "pharo.version"), "utf8")).toBe("130");
    expect(readImageRecord(scanImages(imagesDir)[0]).template).toEqual({ name: moose.name, url: moose.url });
  });

  it("takes no macOS metadata file for an image", async () => {
    const { imagesDir, staging } = setup();
    stubDownloads({
      [pharo.url]: zipArchive([
        { name: "Pharo.image", content: "image" },
        { name: "._Pharo.image", content: "resource fork" },
      ]),
    });

    await createImageFromTemplate(imagesDir, "dev", pharo, staging);

    expect(fs.readFileSync(path.join(imagesDir, "dev", "dev.image"), "utf8")).toBe("image");
  });

  it("writes its template in STON that reads back, quotes and backslashes included", async () => {
    const { imagesDir, staging } = setup();
    const odd = { name: "Ada's \\ Pharo 14", url: "https://example.org/it's.zip" };
    stubDownloads({ [odd.url]: zipArchive([{ name: "Pharo.image", content: "image" }]) });

    await createImageFromTemplate(imagesDir, "dev", odd, staging);

    expect(fs.readFileSync(path.join(imagesDir, "dev", "meta-inf.ston"), "utf8")).toContain(
      "#name : 'Ada\\'s \\\\ Pharo 14'",
    );
    expect(readImageRecord(scanImages(imagesDir)[0]).template).toEqual(odd);
  });

  it("gets an empty changes file when the archive has none", async () => {
    const { imagesDir, staging } = setup();
    stubDownloads({ [pharo.url]: zipArchive([{ name: "Pharo.image", content: "image" }]) });

    await createImageFromTemplate(imagesDir, "dev", pharo, staging);

    expect(fs.readFileSync(path.join(imagesDir, "dev", "dev.changes"), "utf8")).toBe("");
  });

  it("is refused when the store holds the directory already", async () => {
    const { imagesDir, staging } = setup();
    fs.mkdirSync(path.join(imagesDir, "dev"), { recursive: true });
    const { requested } = stubDownloads({});

    await expect(createImageFromTemplate(imagesDir, "dev", pharo, staging)).rejects.toThrow(
      `The store already holds ${path.join(imagesDir, "dev")}.`,
    );
    expect(requested).toEqual([]);
  });

  it("leaves nothing when the archive holds no image, or two", async () => {
    const { imagesDir, staging } = setup();
    for (const [entries, reason] of [
      [[{ name: "README", content: "" }], "holds no .image file"],
      [
        [
          { name: "a.image", content: "" },
          { name: "b.image", content: "" },
        ],
        "holds 2 .image files: a.image, b.image",
      ],
    ] as const) {
      stubDownloads({ [pharo.url]: zipArchive(entries) });

      await expect(createImageFromTemplate(imagesDir, "dev", pharo, staging)).rejects.toThrow(
        `The archive of ${pharo.name} (${pharo.url}) ${reason}`,
      );
      expect(fs.readdirSync(imagesDir)).toEqual([]);
      expect(fs.existsSync(staging)).toBe(false);
    }
  });

  it("leaves nothing when the download fails", async () => {
    const { imagesDir, staging } = setup();
    stubDownloads({ [pharo.url]: 500 });

    await expect(createImageFromTemplate(imagesDir, "dev", pharo, staging)).rejects.toThrow(
      `Could not download ${pharo.url}: it answered 500`,
    );
    expect(fs.readdirSync(imagesDir)).toEqual([]);
    expect(fs.existsSync(staging)).toBe(false);
  });
});
