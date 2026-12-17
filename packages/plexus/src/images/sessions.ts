/**
 * The sessions of agent hosts that used an image, in
 * `<image>/plexus/sessions/`. Each server writes its own file there for a
 * session, so no two write the same one; the files of one session, which
 * several servers can serve, are read as one. A record is told when it can be:
 * one that cannot be written or read is left out, and no call fails for it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRecord } from "../json.js";
import type { ImageCall, ImageSession } from "../types.js";
import type { ImagesContext } from "./context.js";
import {
  errorCode,
  imageFiles,
  isPidAlive,
  ownedName,
  propertiesText,
  readProperties,
  type ImageFiles,
} from "./store.js";

/** A session using an image: its host's id for it, or its server's own. */
export type SessionUse = Pick<ImageSession, "id" | "host" | "project" | "created" | "started">;

/** How a call ended: answered, with an error when it failed, or cancelled by the host before its answer. */
export type CallEnd = "answered" | "failed" | "cancelled";

/** How many sessions an image keeps, the latest to use it; those that still run are kept beyond it. */
const keptSessions = 20;

/** How many calls a session keeps for an image, the latest; those that still run are kept beyond it. */
const keptCalls = 20;

/**
 * How long after its last use a session's server is still looked for: a server
 * killed outright leaves its pid, which another process takes in time.
 */
const servedMs = 7 * 24 * 60 * 60_000;

const extension = ".properties";

/**
 * What this process recorded, by file. Each write is made from here, so that
 * one that fails is made good by the next: Windows can hold a file just written.
 */
const recorded = new Map<string, ImageSession>();

/** Records that the session this process serves uses the image now, by the call when one is given. */
export function recordUse(context: ImagesContext, name: string, use: SessionUse, call?: ImageCall): void {
  attempt(() => {
    const files = imageFiles(context, name);
    const file = ownFile(files, use.id);
    const now = context.now();
    const at = new Date(now).toISOString();
    const own = ownRecord(file);
    // This process's first use takes over what servers now gone recorded.
    const earlier = own === undefined ? recordsIn(files, now).filter(({ session }) => session.id === use.id) : [];
    const gone = earlier.filter(({ session }) => session.pid === undefined);
    const known = own === undefined ? earlier.map(({ session }) => session) : [own];
    record(file, {
      ...merged([{ ...use, firstUsed: at, lastUsed: at }, ...known]),
      pid: process.pid,
      // Those of a server that still runs stay its own.
      calls: kept([...(call === undefined ? [] : [call]), ...(own?.calls ?? gone.flatMap(({ session }) => session.calls ?? []))]),
    });
    if (own === undefined) {
      remove(gone.filter((each) => each.file !== file));
      forgetOldest(files, now);
    }
  });
}

/** Records how a call given to `recordUse` ended: the session used the image until now. */
export function endCall(context: ImagesContext, name: string, id: string, call: ImageCall, end: CallEnd): void {
  attempt(() => {
    const file = ownFile(imageFiles(context, name), id);
    const session = ownRecord(file);
    if (session?.calls?.includes(call)) {
      const ended = new Date(context.now()).toISOString();
      const over: ImageCall = { tool: call.tool, started: call.started, ended, ...(end === "answered" ? {} : { [end]: true }) };
      record(file, { ...session, lastUsed: ended, calls: session.calls.map((each) => (each === call ? over : each)) });
    }
  });
}

/** Records that this process serves the session no more. */
export function endUse(context: ImagesContext, name: string, id: string): void {
  attempt(() => {
    const file = ownFile(imageFiles(context, name), id);
    const session = ownRecord(file);
    recorded.delete(file);
    if (session !== undefined) {
      write(file, { ...session, pid: undefined });
    }
  });
}

/** What this process recorded in its file: nothing once the image is gone, or another has its name. */
function ownRecord(file: string): ImageSession | undefined {
  return fs.existsSync(file) ? recorded.get(file) : undefined;
}

function record(file: string, session: ImageSession): void {
  recorded.set(file, session);
  write(file, session);
}

/** The sessions that used the image, the latest to use it first. */
export function sessionsOf(files: ImageFiles, now: number): ImageSession[] {
  const records = recordsIn(files, now).map(({ session }) => session);
  return [...new Set(records.map(({ id }) => id))]
    .map((id) => merged(records.filter((each) => each.id === id)))
    .sort(latestFirst);
}

/** One session, from what each of its servers recorded. */
function merged(records: readonly ImageSession[]): ImageSession {
  const sorted = [...records].sort(latestFirst);
  const [latest] = sorted;
  const live = sorted.filter((each) => each.pid !== undefined);
  const { pid } = live.find((each) => each.calls?.some((call) => call.running)) ?? live[0] ?? {};
  const calls = kept(records.flatMap((each) => each.calls ?? []));
  return {
    id: latest.id,
    ...(latest.host === undefined ? {} : { host: latest.host }),
    ...(latest.project === undefined ? {} : { project: latest.project }),
    ...(records.some((each) => each.created) ? { created: true as const } : {}),
    ...(records.some((each) => each.started) ? { started: true as const } : {}),
    firstUsed: records.map((each) => each.firstUsed).sort()[0],
    lastUsed: latest.lastUsed,
    ...(pid === undefined ? {} : { pid }),
    ...(calls.length === 0 ? {} : { calls }),
  };
}

/** The calls to keep, the latest first. */
function kept(calls: readonly ImageCall[]): ImageCall[] {
  return [...calls]
    .sort((left, right) => right.started.localeCompare(left.started))
    .filter((call, index) => index < keptCalls || call.running);
}

function latestFirst(left: ImageSession, right: ImageSession): number {
  return right.lastUsed.localeCompare(left.lastUsed);
}

interface SessionRecord {
  file: string;
  session: ImageSession;
}

function recordsIn(files: ImageFiles, now: number): SessionRecord[] {
  const directory = sessionsDirectory(files);
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(extension))
    .flatMap((name) => {
      const file = path.join(directory, name);
      const session = sessionAt(file, now);
      return session === undefined ? [] : [{ file, session }];
    });
}

/** The session a file records, with its server's pid while that runs. */
function sessionAt(file: string, now: number): ImageSession | undefined {
  const record = readProperties(file);
  if (!record?.id || !isTime(record.first) || !isTime(record.last)) {
    return undefined;
  }
  const pid = Number(record.pid);
  const last = Date.parse(record.last);
  // After the machine restarts, its pids name other processes.
  const serves = last > Math.max(now - servedMs, now - os.uptime() * 1000) && isPidAlive(pid);
  const calls = callsIn(record.calls, serves);
  return {
    id: record.id,
    ...(record.host ? { host: { name: record.host, version: record["host.version"] ?? "" } } : {}),
    ...(record.project ? { project: record.project } : {}),
    ...(record.created === "true" ? { created: true as const } : {}),
    ...(record.started === "true" ? { started: true as const } : {}),
    firstUsed: record.first,
    lastUsed: record.last,
    ...(serves ? { pid } : {}),
    ...(calls.length === 0 ? {} : { calls }),
  };
}

/** The calls a record holds. Those its server had not answered run while it does. */
function callsIn(text: string | undefined, serves: boolean): ImageCall[] {
  let calls: unknown;
  try {
    calls = JSON.parse(text ?? "[]");
  } catch {
    return [];
  }
  return (Array.isArray(calls) ? calls : []).flatMap((call: unknown) =>
    isRecord(call) && typeof call.tool === "string" && isTime(call.started)
      ? [
          {
            tool: call.tool,
            started: call.started,
            ...(isTime(call.ended) ? { ended: call.ended } : {}),
            ...(call.failed === true ? { failed: true as const } : {}),
            ...(call.cancelled === true ? { cancelled: true as const } : {}),
            ...(call.running === true && serves ? { running: true as const } : {}),
          },
        ]
      : [],
  );
}

function isTime(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function forgetOldest(files: ImageFiles, now: number): void {
  const forgotten = new Set(
    sessionsOf(files, now)
      .slice(keptSessions)
      .filter(({ pid }) => pid === undefined)
      .map(({ id }) => id),
  );
  if (forgotten.size > 0) {
    remove(recordsIn(files, now).filter(({ session }) => forgotten.has(session.id)));
  }
}

function remove(records: readonly SessionRecord[]): void {
  for (const { file } of records) {
    fs.rmSync(file, { force: true });
  }
}

function sessionsDirectory(files: ImageFiles): string {
  return path.join(files.plexusDir, "sessions");
}

/** This process's file for a session. An id may hold what a file name cannot, so its hash names it. */
function ownFile(files: ImageFiles, id: string): string {
  const hash = crypto.createHash("sha256").update(id).digest("hex").slice(0, 16);
  return path.join(sessionsDirectory(files), `${hash}-${process.pid}${extension}`);
}

/**
 * Written beside and renamed, so that a reader never finds half a record. Only
 * the last directory is made: a delete may have taken the image's.
 */
function write(file: string, session: ImageSession): void {
  const directory = path.dirname(file);
  try {
    fs.mkdirSync(directory);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw error;
    }
  }
  const written = path.join(directory, ownedName("writing-"));
  try {
    fs.writeFileSync(
      written,
      propertiesText({
        id: session.id,
        ...(session.host === undefined ? {} : { host: session.host.name, "host.version": session.host.version }),
        ...(session.project === undefined ? {} : { project: session.project }),
        ...(session.created ? { created: "true" } : {}),
        ...(session.started ? { started: "true" } : {}),
        first: session.firstUsed,
        last: session.lastUsed,
        ...(session.pid === undefined ? {} : { pid: String(session.pid) }),
        ...(session.calls === undefined || session.calls.length === 0 ? {} : { calls: JSON.stringify(session.calls) }),
      }),
      "utf8",
    );
    fs.renameSync(written, file);
  } catch (error) {
    fs.rmSync(written, { force: true });
    throw error;
  }
}

function attempt(record: () => void): void {
  try {
    record();
  } catch {
    // The image went, or its files cannot be written.
  }
}
