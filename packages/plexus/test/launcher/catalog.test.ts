import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { catalogUrl, findTemplate, hasCatalog, readCatalog, updateCatalog } from "../../src/launcher/catalog.js";
import { tempHome } from "../support/fakeLauncher.js";
import { stubDownloads } from "../support/fetchStub.js";
import { sourcesList } from "../support/sourcesList.js";

describe("the catalog", () => {
  it("is Pharo Launcher's sources list", () => {
    expect(catalogUrl).toBe("https://files.pharo.org/pharo-launcher/sources.list");
  });

  it("reads the URL groups of a sources list, in its order, and leaves the listings out", () => {
    expect(readCatalog(sourcesList)).toEqual({
      groups: [
        {
          name: "Official distributions",
          templates: [
            { name: "Pharo 14.0 - 64bit (stable)", url: "https://files.pharo.org/image/140/latest-64.zip" },
            {
              name: "Moose Suite 13 (stable)",
              url: "https://github.com/moosetechnology/Moose/releases/download/continuous/Moose13-x64.zip",
            },
          ],
        },
        {
          name: "Deprecated distributions",
          templates: [{ name: "Pharo 9.0 - 64bit (old stable)", url: "https://files.pharo.org/image/90/stable-64.zip" }],
        },
      ],
    });
  });

  it("finds a template by its name and category", () => {
    const catalog = readCatalog(sourcesList);
    expect(findTemplate(catalog, "Pharo 9.0 - 64bit (old stable)", "Deprecated distributions")?.url).toBe(
      "https://files.pharo.org/image/90/stable-64.zip",
    );
    expect(findTemplate(catalog, "Pharo 9.0 - 64bit (old stable)", "Official distributions")).toBeUndefined();
  });

  it("reads nothing from what is not a sources list", () => {
    expect(readCatalog("<html>Not Found</html>")).toEqual({ groups: [] });
    expect(readCatalog("")).toEqual({ groups: [] });
  });
});

describe("updating the catalog", () => {
  const url = "https://example.org/sources.list";

  function setup(withList = false): { file: string; staging: string } {
    const home = tempHome();
    const file = path.join(home, "templates", "sources.list");
    if (withList) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, sourcesList);
    }
    return { file, staging: path.join(home, "tmp", "staging") };
  }

  it("writes the list fetched, staged apart", async () => {
    const { file, staging } = setup();
    stubDownloads({ [url]: sourcesList });

    await updateCatalog(file, staging, url);

    expect(fs.readFileSync(file, "utf8")).toBe(sourcesList);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["sources.list"]);
    expect(fs.existsSync(staging)).toBe(false);
  });

  it("keeps the list it has when the fetch fails, or brings no group", async () => {
    for (const answer of [503, "<html>maintenance</html>"]) {
      const { file, staging } = setup(true);
      stubDownloads({ [url]: answer });

      await updateCatalog(file, staging, url);

      expect(fs.readFileSync(file, "utf8")).toBe(sourcesList);
      expect(fs.readdirSync(path.dirname(file))).toEqual(["sources.list"]);
      expect(fs.existsSync(staging)).toBe(false);
    }
  });

  it("says why when it has no list to keep", async () => {
    const { file, staging } = setup();
    stubDownloads({});

    await expect(updateCatalog(file, staging, url)).rejects.toThrow(`Could not download ${url}: it answered 404`);
    expect(hasCatalog(file)).toBe(false);
  });

  it("takes two refreshes at once", async () => {
    const home = tempHome();
    const file = path.join(home, "templates", "sources.list");
    stubDownloads({ [url]: sourcesList });

    await Promise.all([
      updateCatalog(file, path.join(home, "tmp", "a"), url),
      updateCatalog(file, path.join(home, "tmp", "b"), url),
    ]);

    expect(fs.readFileSync(file, "utf8")).toBe(sourcesList);
    expect(fs.readdirSync(path.join(home, "tmp"))).toEqual([]);
  });
});
