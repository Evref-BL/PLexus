/**
 * What the servers of the templates' archives say of them, without a
 * download: whether an archive is there, and, for a template whose name and
 * URL say no Pharo version, the version its archive was made with.
 */
import type { CatalogTemplate } from "./models.js";
import { versionFromTemplate } from "./vms.js";

/** What is known of an archive: nothing when its server says nothing in time. */
export interface ArchiveLook {
  /** Its server answers that there is no such file. */
  gone?: true;
  /** The Pharo version, `80` for 8.0. */
  version?: string;
}

/** How long all the servers together may take: a list of templates waits for them. */
const lookTimeoutMs = 1_000;

/** The end of an archive to read: a zip ends with the names of its files. */
const tailBytes = 65_536;

/** Asks every server at once, and answers for each template, in the same order. */
export async function lookAtArchives(
  templates: readonly CatalogTemplate[],
  timeoutMs: number = lookTimeoutMs,
): Promise<ArchiveLook[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  return Promise.all(templates.map((template) => look(template, signal).catch(() => ({}))));
}

async function look(template: CatalogTemplate, signal: AbortSignal): Promise<ArchiveLook> {
  const unsaid = versionFromTemplate(template) === undefined;
  const response = await fetch(template.url, {
    redirect: "follow",
    signal,
    ...(unsaid ? { headers: { range: `bytes=-${tailBytes}` } } : { method: "HEAD" }),
  });
  // A server that gives no part of a file answers the whole one, or an error.
  if (response.status !== 206) {
    await response.body?.cancel();
    return response.status === 404 || response.status === 410 ? { gone: true } : {};
  }
  const names = Buffer.from(await response.arrayBuffer()).toString("latin1");
  // The sources file an image reads names its version: `Pharo8.0-32bit-a153e04.sources`.
  // Not its bits: 64-bit images of Pharo 8 read that one too.
  const sources = /Pharo(\d+)\.(\d+)-(?:32|64)bit-[0-9a-f]+\.sources/.exec(names);
  return sources === null ? {} : { version: `${sources[1]}${sources[2]}` };
}
