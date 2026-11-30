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

  function catalogFile(): string {
    return path.join(tempHome(), "templates", "sources.list");
  }

  it("writes the list fetched", async () => {
    const file = catalogFile();
    stubDownloads({ [url]: sourcesList });

    expect(await updateCatalog(file, url)).toEqual({});
    expect(fs.readFileSync(file, "utf8")).toBe(sourcesList);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["sources.list"]);
  });

  it("keeps the list it has when the fetch fails, and says why", async () => {
    const file = catalogFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, sourcesList);
    stubDownloads({ [url]: 503 });

    const updated = await updateCatalog(file, url);

    expect(updated.kept).toContain(`Could not download ${url}: it answered 503`);
    expect(fs.readFileSync(file, "utf8")).toBe(sourcesList);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["sources.list"]);
  });

  it("keeps the list it has over one that lists no group", async () => {
    const file = catalogFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, sourcesList);
    stubDownloads({ [url]: "<html>maintenance</html>" });

    expect((await updateCatalog(file, url)).kept).toBe(`${url} lists no template group`);
    expect(hasCatalog(file)).toBe(true);
  });

  it("says why when it has no list to keep", async () => {
    const file = catalogFile();
    stubDownloads({});

    await expect(updateCatalog(file, url)).rejects.toThrow(`Could not download ${url}: it answered 404`);
    expect(hasCatalog(file)).toBe(false);
  });
});
