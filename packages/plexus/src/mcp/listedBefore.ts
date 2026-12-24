/**
 * What a session was last listed of a project's images, for the server that
 * serves it next. A host that resumes a session starts another server, and
 * tells its agent which tools that server lists no more. Only a session the
 * host names as it starts the server is known again. A record that cannot be
 * written or read, or that holds anything but tools, is left out, and no
 * listing fails for it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isSpecType, type Tool } from "@modelcontextprotocol/server";
import { listedRoot } from "../home.js";
import { ownedName } from "../images/store.js";

/** How long a record holds that no server writes again. */
const keptMs = 30 * 24 * 60 * 60_000;

/** The files made here: a record, or one a server was still writing. Any other is someone else's. */
const madeHere = /^([0-9a-f]{32}\.json|writing-\d+-[0-9a-f]{8})$/;

/**
 * Whose record it is: the session, and the scope the host gave the server,
 * null when it serves every image. There is no scope for a server that learns
 * its project from the host, since it is asked for its tools before.
 */
export interface RecordKey {
  session: string;
  scope?: string | null;
}

export class ListedBefore {
  /** What this server wrote, by file. */
  private readonly written = new Map<string, string>();

  /** The records are in `home`; none are kept without one. */
  constructor(private readonly home: string | undefined) {}

  /** The tools each image listed the last time one did: none when that is not known. */
  read(key: RecordKey | undefined): Tool[][] {
    const file = this.fileOf(key);
    try {
      if (file === undefined || isOld(file)) {
        return [];
      }
      const listed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      return Array.isArray(listed) && listed.every((tools) => Array.isArray(tools) && tools.every(isSpecType.Tool)) ? listed : [];
    } catch {
      return [];
    }
  }

  write(key: RecordKey | undefined, listed: Tool[][]): void {
    const file = this.fileOf(key);
    const text = JSON.stringify(listed);
    if (file === undefined || this.written.get(file) === text) {
      return;
    }
    // Written beside and renamed, so that a reader never finds half a record.
    const writing = path.join(path.dirname(file), ownedName("writing-"));
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (this.written.size === 0) {
        forgetOld(path.dirname(file));
      }
      fs.writeFileSync(writing, text, "utf8");
      fs.renameSync(writing, file);
      this.written.set(file, text);
    } catch {
      // What was written beside, if anything, goes with the old records.
    }
  }

  /** An id may hold what a file name cannot, so a hash names the file. */
  private fileOf(key: RecordKey | undefined): string | undefined {
    if (this.home === undefined || key === undefined) {
      return undefined;
    }
    const named = key.scope === undefined ? [key.session] : [key.session, key.scope?.toLowerCase() ?? null];
    const hash = crypto.createHash("sha256").update(JSON.stringify(named)).digest("hex");
    return path.join(listedRoot(this.home), `${hash.slice(0, 32)}.json`);
  }
}

function isOld(file: string): boolean {
  return Date.now() - fs.statSync(file).mtimeMs > keptMs;
}

/** Removes the records of sessions long gone, and what a server killed as it wrote left. */
function forgetOld(directory: string): void {
  for (const name of fs.readdirSync(directory).filter((each) => madeHere.test(each))) {
    const file = path.join(directory, name);
    try {
      if (isOld(file)) {
        fs.rmSync(file, { force: true });
      }
    } catch {
      // Another server removed it first.
    }
  }
}
