/**
 * The template catalog: Pharo Launcher's sources list, which its maintainers
 * publish and every launcher reads. PLexus reads its URL groups, each a
 * template category of templates, each a name and the URL of a zip archive.
 * Its HTTP listings, which list every build of a Pharo version, and the
 * templates a launcher keeps on disk are left out.
 */
import fs from "node:fs";
import path from "node:path";
import { download } from "./download.js";
import { removeQuietly } from "./files.js";
import type { Catalog, CatalogGroup, CatalogTemplate } from "./models.js";
import { listElements, objectFields, stringValue, symbolValue, urlValue } from "./ston.js";

/** Where Pharo Launcher reads its sources list (`PhLPharoTemplateSources class>>defaultSourcesUrl`). */
export const catalogUrl = "https://files.pharo.org/pharo-launcher/sources.list";

const catalogTimeoutMs = 60_000;

/**
 * Downloads the sources list to `file` by way of `staging`, a directory that
 * does not exist yet, on the same file system, removed either way. When that
 * fails and `file` holds an earlier list, it is kept. Throws when there is no
 * list at all.
 */
export async function updateCatalog(file: string, staging: string, url: string = catalogUrl): Promise<void> {
  const fresh = path.join(staging, "sources.list");
  try {
    await download(url, fresh, catalogTimeoutMs);
    if (readCatalog(fs.readFileSync(fresh, "utf8")).groups.length === 0) {
      throw new Error(`${url} lists no template group`);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.renameSync(fresh, file);
  } catch (error) {
    if (!hasCatalog(file)) {
      throw error;
    }
  } finally {
    await removeQuietly(staging);
  }
}

/** Whether `file` holds a sources list with at least one group. */
export function hasCatalog(file: string): boolean {
  try {
    return readCatalog(fs.readFileSync(file, "utf8")).groups.length > 0;
  } catch {
    return false;
  }
}

/** The URL groups of a sources list, in its order. */
export function readCatalog(source: string): Catalog {
  const groups: CatalogGroup[] = [];
  for (const element of listElements(source.trim())) {
    const fields = objectFields(element);
    const name = stringValue(fields?.get("name"));
    if (fields === undefined || symbolValue(fields.get("type")) !== "URLGroup" || !name) {
      continue;
    }
    const templates = listElements(fields.get("templates")).flatMap((template): CatalogTemplate[] => {
      const templateFields = objectFields(template);
      const templateName = stringValue(templateFields?.get("name"));
      const url = urlValue(templateFields?.get("url"));
      return templateFields !== undefined &&
        symbolValue(templateFields.get("type")) === "URL" &&
        templateName &&
        url
        ? [{ name: templateName, url }]
        : [];
    });
    groups.push({ name, templates });
  }
  return { groups };
}

/** The template `name` of category `category`, if the catalog has it. */
export function findTemplate(
  catalog: Catalog,
  name: string,
  category: string,
): CatalogTemplate | undefined {
  return catalog.groups
    .find((group) => group.name === category)
    ?.templates.find((template) => template.name === name);
}
