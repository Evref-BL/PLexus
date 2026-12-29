import * as texts from "../answers/texts.js";
import { PlexusError } from "../errors.js";
import { failureMessage } from "../launcher/port.js";
import type { CatalogTemplate } from "../launcher/models.js";
import { versionFromTemplate } from "../launcher/vms.js";
import type { Template } from "../types.js";
import type { ImagesContext } from "./context.js";
import { cannotRun } from "./runnable.js";

/** A template of the catalog, with its category. */
type Listed = CatalogTemplate & { category: string };

/**
 * The templates an image can be made from, with their category, from the
 * current catalog, fetched first. Those that cannot work are left out: made
 * with a Pharo that PLexus does not run, or with an archive that is not
 * there. A name in two categories is marked ambiguous: a create from it has
 * to say which.
 */
export async function templates(context: ImagesContext): Promise<Template[]> {
  const runnable = (await catalogTemplates(context)).filter((template) => cannotUse(template) === undefined);
  const archives = await context.launcher().templateArchives(runnable);
  return withAmbiguity(runnable.filter((_, index) => !archives[index]!.gone && cannotRun(archives[index]!) === undefined));
}

/** Every template of the current catalog, fetched first. */
async function catalogTemplates(context: ImagesContext): Promise<Listed[]> {
  const result = await context.launcher().catalog({ refresh: true });
  if (!result.ok || result.data === undefined) {
    throw new PlexusError("launcher-failed", failureMessage(result));
  }

  const listed: Listed[] = [];
  for (const group of result.data.groups) {
    for (const template of group.templates) {
      if (!listed.some((seen) => seen.name === template.name && seen.category === group.name)) {
        listed.push({ ...template, category: group.name });
      }
    }
  }

  return listed;
}

function withAmbiguity(listed: readonly Listed[]): Template[] {
  return listed.map(({ name, category }) => ({
    name,
    category,
    ...(listed.some((other) => other.name === name && other.category !== category) ? { ambiguous: true } : {}),
  }));
}

/** Why no image can be made from the template, as its name and its URL, when known, say it. */
function cannotUse(template: { name: string; url?: string }): string | undefined {
  const line = mainline(template.name);
  const version = line?.family === "pharo" ? `${line.major}${line.minor}` : versionFromTemplate(template);
  return cannotRun({
    ...(version === undefined ? {} : { version }),
    ...(line?.bits === undefined ? {} : { bits: String(line.bits) }),
  });
}

/**
 * The template a create uses: the one given, found in the catalog
 * (see `chooseTemplate`), or the current stable Pharo when none is given. A
 * name given with its category is taken as it is, without listing, so that a
 * create from a base already built needs no network. One made with a Pharo
 * that PLexus does not run is refused before its archive is downloaded.
 */
export async function resolveTemplate(
  context: ImagesContext,
  given?: string,
  category?: string,
): Promise<Template> {
  if (given !== undefined && category !== undefined) {
    refuseUnusable({ name: given });
    return { name: given, category };
  }
  const listed = await catalogTemplates(context);
  const chosen = chooseTemplate(withAmbiguity(listed), given, category);
  refuseUnusable(listed.find((each) => each.name === chosen.name && each.category === chosen.category) ?? chosen);
  return chosen;
}

function refuseUnusable(template: { name: string; url?: string }): void {
  const reason = cannotUse(template);
  if (reason !== undefined) {
    throw new PlexusError("invalid-arguments", texts.cannotUseTemplate(template.name, reason));
  }
}

/** What a mainline Pharo or Moose template's name says: its family, version and labels. */
interface Mainline {
  family: Family;
  major: number;
  minor: number;
  bits?: number;
  labels: string[];
}

type Family = "pharo" | "moose";

const families: readonly Family[] = ["pharo", "moose"];

// The catalog's names: "Pharo 14.0 - 64bit (stable)", "Pharo 5.0",
// "Moose Suite 13 (stable)", "Moose Suite 8.0". A suffix such as
// " - Pharo 14" makes a variant, which only its exact name finds.
const pharoName = /^pharo (\d+)\.(\d+)(?: - (32|64)bit)?(?: \(([^()]*)\))?$/i;
const mooseName = /^moose suite (\d+)(?:\.(\d+))?(?: \(([^()]*)\))?$/i;

// The categories the same name is taken from, first to last, when it is in several.
const preferredCategories = ["Official distributions", "Deprecated distributions"];

function mainline(name: string): Mainline | undefined {
  const pharo = pharoName.exec(name);
  if (pharo !== null) {
    return {
      family: "pharo",
      major: Number(pharo[1]),
      minor: Number(pharo[2]),
      ...(pharo[3] === undefined ? {} : { bits: Number(pharo[3]) }),
      labels: labelsOf(pharo[4]),
    };
  }
  const moose = mooseName.exec(name);
  if (moose !== null) {
    return { family: "moose", major: Number(moose[1]), minor: Number(moose[2] ?? 0), labels: labelsOf(moose[3]) };
  }
  return undefined;
}

/** A label of a version not released yet, whose archive is rebuilt as it is developed. */
function isUnreleased(label: string): boolean {
  return /^(development|latest|next)\b/.test(label);
}

/**
 * Whether a base of the template follows the builds of its archive: a
 * mainline version not released yet, whose archive is rebuilt as it is
 * developed. Other archives change too, but a base of them is built again
 * only when asked.
 */
export function followsBuilds(template: string): boolean {
  return mainline(template)?.labels.some(isUnreleased) === true;
}

/** "development version, latest" -> ["development version", "latest"]; "old-stable" -> ["old stable"]. */
function labelsOf(text: string | undefined): string[] {
  return text === undefined ? [] : text.split(",").map(normalized).filter((label) => label !== "");
}

function normalized(text: string): string {
  return text.trim().toLowerCase().replace(/[-_]/g, " ").replace(/\s+/g, " ");
}

/** A name without the label that ends it or stands before its " - ": "Moose Suite 13 (stable) - Pharo 14" -> "moose suite 13 pharo 14". */
function unlabelled(name: string): string {
  return normalized(name.replace(/\([^()]*\)/g, " "));
}

/** What a loose request asks for: a version of a family, or a label of one. */
type Wanted =
  | { family?: Family; major: number; minor?: number; pharoDigits?: boolean }
  | { family?: Family; label: string };

const labelWords: Record<string, string> = {
  stable: "stable",
  "old stable": "old stable",
  oldstable: "old stable",
  "next stable": "next stable",
  development: "development",
  dev: "development",
  latest: "latest",
};

function wanted(given: string): Wanted | undefined {
  // In a name written with its version, the version decides: its label may have moved.
  const request = /^(pharo|moose suite|moose)? ?(.*)$/.exec(unlabelled(given).replace(/(\d) 64 ?bits?$/, "$1"));
  if (request === null) {
    return undefined;
  }
  const family = request[1] === undefined ? undefined : request[1] === "pharo" ? "pharo" : "moose";
  const rest = request[2];
  const label = labelWords[rest];
  if (label !== undefined) {
    return { ...(family === undefined ? {} : { family }), label };
  }
  const version = /^v?(\d+)(?:\.(\d+))?$/.exec(rest);
  if (version === null) {
    return undefined;
  }
  return {
    ...(family === undefined ? {} : { family }),
    major: Number(version[1]),
    ...(version[2] === undefined ? {} : { minor: Number(version[2]) }),
    ...(version[2] === undefined ? { pharoDigits: true } : {}),
  };
}

/**
 * The major a version written without a dot names: below 20, itself; from 20
 * on, a series as files.pharo.org writes it, `140` for 14 and `60` for 6, and
 * no version when it does not end in 0.
 */
function pharoMajor(digits: number): number | undefined {
  if (digits < 20) {
    return digits;
  }
  return digits % 10 === 0 ? digits / 10 : undefined;
}

/**
 * The template a create names, from the catalog:
 *
 * 1. a template of that exact name;
 * 2. else of that name in another case;
 * 3. else, for mainline Pharo and Moose only, one found loosely: a version
 *    (`14`, `14.0`, `140`, `Pharo 14`, `Moose 13`) names the newest template
 *    of its major, or of its minor when that is listed; a label (`stable`,
 *    `old stable`, `development`, `latest`) the template carrying it; and a
 *    mainline name with another label or none, its version. A 32-bit
 *    template is found by its name only;
 * 4. else the one template of that name but for the label in parentheses,
 *    when a single one has it.
 *
 * With none given, the current stable Pharo. On a conflict Pharo comes
 * first, then Moose, then the others; the same name in several categories
 * takes the category given, else Official distributions, then Deprecated
 * distributions, and is refused as ambiguous when neither holds it.
 */
export function chooseTemplate(listed: readonly Template[], given?: string, category?: string): Template {
  const candidates = category === undefined ? listed : listed.filter((each) => each.category === category);
  if (given === undefined) {
    return stablePharo(candidates);
  }
  const exact = candidates.filter((each) => each.name === given);
  if (exact.length > 0) {
    return oneCategory(given, exact);
  }
  const anyCase = candidates.filter((each) => normalized(each.name) === normalized(given));
  if (anyCase.length > 0) {
    return oneCategory(anyCase[0].name, firstFamily(anyCase));
  }
  const loose = wanted(given);
  const found = loose === undefined ? undefined : looseMatch(candidates, loose);
  if (found !== undefined) {
    return found;
  }
  const butForLabel = candidates.filter((each) => unlabelled(each.name) === unlabelled(given));
  if (new Set(butForLabel.map((each) => each.name)).size !== 1) {
    throw new PlexusError("unknown-template", texts.unknownTemplate(given));
  }
  return oneCategory(butForLabel[0].name, butForLabel);
}

function stablePharo(listed: readonly Template[]): Template {
  const pharo = mainlines(listed).filter(({ line }) => line.family === "pharo");
  const stable = pharo.filter(({ line }) => line.labels.includes("stable"));
  const released = pharo.filter(({ line }) => !line.labels.some(isUnreleased));
  const chosen = newest(stable.length > 0 ? stable : released);
  if (chosen === undefined) {
    throw new PlexusError("unknown-template", texts.noStableTemplate());
  }
  return chosen;
}

function looseMatch(listed: readonly Template[], loose: Wanted): Template | undefined {
  for (const family of loose.family === undefined ? families : [loose.family]) {
    const ofFamily = mainlines(listed).filter(({ line }) => line.family === family);
    let fits: Array<{ template: Template; line: Mainline }>;
    if ("label" in loose) {
      fits = ofFamily.filter(({ line }) =>
        line.labels.some((label) => label === loose.label || label.startsWith(`${loose.label} `)),
      );
    } else {
      const major = family === "pharo" && loose.pharoDigits === true ? pharoMajor(loose.major) : loose.major;
      const ofMajor = ofFamily.filter(({ line }) => line.major === major);
      const ofMinor =
        loose.minor === undefined ? [] : ofMajor.filter(({ line }) => line.minor === loose.minor);
      fits = ofMinor.length > 0 ? ofMinor : ofMajor;
    }
    const chosen = newest(fits);
    if (chosen !== undefined) {
      return chosen;
    }
  }
  return undefined;
}

/** The mainline templates of a list, 32-bit ones left out. */
function mainlines(listed: readonly Template[]): Array<{ template: Template; line: Mainline }> {
  return listed.flatMap((template) => {
    const line = mainline(template.name);
    return line === undefined || line.bits === 32 ? [] : [{ template, line }];
  });
}

/** The newest version among these; of one name in several categories, the preferred category's. */
function newest(fits: ReadonlyArray<{ template: Template; line: Mainline }>): Template | undefined {
  const sorted = [...fits].sort(
    (a, b) => b.line.major - a.line.major || b.line.minor - a.line.minor,
  );
  if (sorted.length === 0) {
    return undefined;
  }
  const name = sorted[0].template.name;
  return byPreference(sorted.filter(({ template }) => template.name === name).map(({ template }) => template));
}

/** The family that comes first among templates of one name in another case: Pharo, Moose, then the others. */
function firstFamily(found: readonly Template[]): Template[] {
  const rank = (template: Template) => {
    const family = mainline(template.name)?.family;
    return family === undefined ? families.length : families.indexOf(family);
  };
  const best = Math.min(...found.map(rank));
  const first = found.filter((template) => rank(template) === best);
  return first.filter((template) => template.name === first[0].name);
}

function oneCategory(name: string, found: readonly Template[]): Template {
  if (found.length === 1) {
    return { name: found[0].name, category: found[0].category };
  }
  const preferred = byPreference(found, false);
  if (preferred !== undefined) {
    return preferred;
  }
  const names = found.map((each) => each.category);
  throw new PlexusError(
    "ambiguous-template",
    `Template ${name} is in several categories: ${names.join(", ")}. Say which with a category.`,
    { categories: names },
  );
}

function byPreference(found: readonly Template[], orFirst = true): Template | undefined {
  for (const category of preferredCategories) {
    const inIt = found.find((each) => each.category === category);
    if (inIt !== undefined) {
      return { name: inIt.name, category: inIt.category };
    }
  }
  return orFirst && found.length > 0 ? { name: found[0].name, category: found[0].category } : undefined;
}
