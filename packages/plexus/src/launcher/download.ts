/**
 * Fetching a file over HTTP, into place only once it is whole: a download
 * that fails or is stopped leaves nothing under the file's name.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** How long a download may take, whole, unless its caller says otherwise. */
const downloadTimeoutMs = 30 * 60_000;

/** A download that failed, with the status the server answered, when it answered. */
export class DownloadError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "DownloadError";
  }
}

/**
 * Downloads `url` to `file`, following redirects, and answers which build of
 * the file it got (see `buildOf`). Throws why it could not, naming the URL.
 */
export async function download(
  url: string,
  file: string,
  timeoutMs: number = downloadTimeoutMs,
): Promise<{ build?: string }> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const partial = `${file}.partial-${crypto.randomBytes(4).toString("hex")}`;
  try {
    let response: Response;
    try {
      response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new DownloadError(`Could not download ${url}: ${reason(error)}`);
    }
    if (!response.ok || response.body === null) {
      throw new DownloadError(
        `Could not download ${url}: it answered ${response.status} ${response.statusText}`.trimEnd(),
        response.status,
      );
    }
    try {
      await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(partial));
    } catch (error) {
      throw new DownloadError(`Could not download ${url}: ${reason(error)}`);
    }
    fs.renameSync(partial, file);
    const build = buildOf(response.headers);
    return build === undefined ? {} : { build };
  } finally {
    fs.rmSync(partial, { force: true });
  }
}

/** How long asking which build a URL serves may take: a create waits for it. */
const buildTimeoutMs = 5_000;

/**
 * Which build of the file `url` serves now, as `buildOf` says, asking only
 * its headers. Undefined when the server does not say, or cannot be asked.
 */
export async function currentBuild(url: string, timeoutMs: number = buildTimeoutMs): Promise<string | undefined> {
  try {
    const response = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    return response.ok ? buildOf(response.headers) : undefined;
  } catch {
    return undefined;
  }
}

/** A build of a file, as its server tells them apart: its ETag, else when it was last modified. */
function buildOf(headers: Headers): string | undefined {
  return headers.get("etag") ?? headers.get("last-modified") ?? undefined;
}

function reason(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError") {
      return "it took too long";
    }
    const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
    return `${error.message}${cause}`;
  }
  return String(error);
}
