import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repairCopiedImageMetadataInDirectory } from "../../src/launcher/imageMetadata.js";
import { tempHome } from "../support/fakeLauncher.js";

/** A copy's directory holding `<name>.image` and this meta-inf.ston; its meta-inf.ston path. */
function copiedImage(name: string, metaInf: string[] | undefined): { directory: string; metaInfPath: string } {
  const directory = path.join(tempHome(), name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${name}.image`), "");
  const metaInfPath = path.join(directory, "meta-inf.ston");
  if (metaInf !== undefined) {
    fs.writeFileSync(metaInfPath, [...metaInf, ""].join("\n"));
  }
  return { directory, metaInfPath };
}

function imageFile(pathSource: string, origin: string): string[] {
  return [
    "PhLImage {",
    "\t#vmManager : PhLVirtualMachineManager {",
    "\t\t#imageFile : FileLocator {",
    `\t\t\t#path : RelativePath [ ${pathSource} ],`,
    `\t\t\t#origin : #${origin}`,
    "\t\t}",
    "\t}",
    "}",
  ];
}

describe("repairing a copied image's meta-inf.ston", () => {
  it("names the copy in the path of the image file", () => {
    const { directory, metaInfPath } = copiedImage(
      "SmokeTarget",
      imageFile("'MCP12-2', 'MCP12-2.image'", "launcherImagesLocation"),
    );

    expect(
      repairCopiedImageMetadataInDirectory({ directory, image: "MCP12-2", newImage: "SmokeTarget" }),
    ).toEqual({ kind: "repaired", metaInfPath });
    expect(fs.readFileSync(metaInfPath, "utf8")).toContain("RelativePath [ 'SmokeTarget', 'SmokeTarget.image' ]");
  });

  it("names the copy where the path went through a temporary root, and makes it relative to the images", () => {
    const { directory, metaInfPath } = copiedImage(
      "Task",
      imageFile(
        "'home-cache-run', 'home', 'profiles', 'pharo-launcher-mcp', 'image-cache', 'images', 'Base', 'Base.image'",
        "temp",
      ),
    );

    expect(repairCopiedImageMetadataInDirectory({ directory, image: "Base", newImage: "Task" })).toEqual({
      kind: "repaired",
      metaInfPath,
    });
    const repaired = fs.readFileSync(metaInfPath, "utf8");
    expect(repaired).toContain("RelativePath [ 'Task', 'Task.image' ]");
    expect(repaired).toContain("#origin : #launcherImagesLocation");
    expect(repaired).not.toContain("home-cache-run");
    expect(repaired).not.toContain("Base.image");
  });

  it("keeps STON's doubled quotes in the names it reads and writes", () => {
    const { directory, metaInfPath } = copiedImage(
      "Task's Target",
      imageFile("'tmp-root', 'Base''s Image', 'Base''s Image.image'", "temp"),
    );

    expect(
      repairCopiedImageMetadataInDirectory({ directory, image: "Base's Image", newImage: "Task's Target" }),
    ).toEqual({ kind: "repaired", metaInfPath });
    const repaired = fs.readFileSync(metaInfPath, "utf8");
    expect(repaired).toContain("RelativePath [ 'Task''s Target', 'Task''s Target.image' ]");
    expect(repaired).not.toContain("Base''s Image.image");
  });

  it("leaves meta-inf.ston as it is when no path names the image it was copied from", () => {
    const metaInf = imageFile("'Other', 'Other.image'", "launcherImagesLocation");
    const { directory, metaInfPath } = copiedImage("Task", metaInf);

    expect(repairCopiedImageMetadataInDirectory({ directory, image: "Base", newImage: "Task" })).toEqual({
      kind: "unchanged",
      metaInfPath,
    });
    expect(fs.readFileSync(metaInfPath, "utf8")).toBe([...metaInf, ""].join("\n"));
  });

  it("skips a copy that has no meta-inf.ston, or whose image file is not named after it", () => {
    const bare = copiedImage("Task", undefined);
    expect(
      repairCopiedImageMetadataInDirectory({ directory: bare.directory, image: "Base", newImage: "Task" }),
    ).toEqual({
      kind: "skipped",
      metaInfPath: bare.metaInfPath,
      diagnostic: "Copied image metadata file does not exist.",
    });

    const misnamed = copiedImage("Base", imageFile("'Base', 'Base.image'", "launcherImagesLocation"));
    expect(
      repairCopiedImageMetadataInDirectory({ directory: misnamed.directory, image: "Base", newImage: "Task" }),
    ).toEqual({
      kind: "skipped",
      metaInfPath: misnamed.metaInfPath,
      diagnostic: "Copied image file does not use the requested target name.",
    });
    expect(fs.readFileSync(misnamed.metaInfPath, "utf8")).toContain("RelativePath [ 'Base', 'Base.image' ]");
  });
});
