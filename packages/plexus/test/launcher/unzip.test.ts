import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { unzip } from "../../src/launcher/unzip.js";
import { tempHome } from "../support/fakeLauncher.js";
import { zipArchive, type ZipEntry } from "../support/zip.js";

function archive(entries: readonly ZipEntry[]): { archive: string; target: string } {
  const dir = tempHome();
  const file = path.join(dir, "archive.zip");
  fs.writeFileSync(file, zipArchive(entries));
  return { archive: file, target: path.join(dir, "unpacked") };
}

describe("unpacking an archive", () => {
  it("makes its folders and files", async () => {
    const { archive: file, target } = archive([
      { name: "Pharo/" },
      { name: "Pharo/Pharo.image", content: "image" },
      { name: "Pharo/deep/pharo.version", content: "140" },
    ]);

    await unzip(file, target);

    expect(fs.readFileSync(path.join(target, "Pharo", "Pharo.image"), "utf8")).toBe("image");
    expect(fs.readFileSync(path.join(target, "Pharo", "deep", "pharo.version"), "utf8")).toBe("140");
  });

  it.skipIf(process.platform === "win32")("keeps an executable executable", async () => {
    const { archive: file, target } = archive([
      { name: "pharo", content: "#!/bin/sh\n", mode: 0o755 },
      { name: "README", content: "read me" },
    ]);

    await unzip(file, target);

    expect(fs.statSync(path.join(target, "pharo")).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(target, "README")).mode & 0o111).toBe(0);
  });

  it("keeps a link to a file of the archive, or copies the file where links cannot be made", async () => {
    const { archive: file, target } = archive([
      { name: "lib/libgit2.1.9.dylib", content: "library" },
      { name: "lib/libgit2.dylib", linkTo: "libgit2.1.9.dylib" },
    ]);

    await unzip(file, target);

    expect(fs.readFileSync(path.join(target, "lib", "libgit2.dylib"), "utf8")).toBe("library");
  });

  it("refuses an entry that would land outside its target, naming the archive", async () => {
    const { archive: file, target } = archive([{ name: "../escaped", content: "x" }]);

    await expect(unzip(file, target)).rejects.toThrow(`Could not unpack ${file}: `);
    expect(fs.existsSync(path.join(path.dirname(target), "escaped"))).toBe(false);
  });

  it("refuses a link that points outside its target", async () => {
    const { archive: file, target } = archive([{ name: "passwd", linkTo: "../../../../etc/passwd" }]);

    await expect(unzip(file, target)).rejects.toThrow("its link passwd points outside");
  });

  it.skipIf(process.platform === "win32")("refuses a chain of links that leads outside its target", async () => {
    const { archive: file, target } = archive([
      { name: "a/b/up", linkTo: "../.." },
      { name: "out", linkTo: "a/b/up/.." },
    ]);

    await expect(unzip(file, target)).rejects.toThrow("its link out leads outside");
  });

  it.skipIf(process.platform === "win32")("refuses a link that leads to nothing", async () => {
    const { archive: file, target } = archive([{ name: "meta-inf.ston", linkTo: "missing" }]);

    await expect(unzip(file, target, "https://example.org/t.zip")).rejects.toThrow(
      "Could not unpack https://example.org/t.zip: its link meta-inf.ston leads to nothing",
    );
  });

  it("says when the file is not a zip archive", async () => {
    const dir = tempHome();
    const file = path.join(dir, "page.zip");
    fs.writeFileSync(file, "<html>Not Found</html>");

    await expect(unzip(file, path.join(dir, "unpacked"))).rejects.toThrow(`Could not unpack ${file}:`);
  });
});
