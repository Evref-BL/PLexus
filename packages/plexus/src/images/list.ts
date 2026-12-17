import fs from "node:fs";
import path from "node:path";
import { readImageDirectory, readImageRecord } from "../launcher/imageStore.js";
import type { ImageRecord } from "../launcher/models.js";
import { storeRoot } from "../home.js";
import type { LauncherProcess } from "../launcher/port.js";
import type { Endpoint, ImageInfo, ImageState, ImageTelemetry } from "../types.js";
import { buildingState, type ClaimState } from "./claims.js";
import type { ImagesContext } from "./context.js";
import { readEndpointHandoff, type EndpointHandoff } from "../forward/endpointHandoffFormat.js";
import { endpointUrl, observeEndpoint, type EndpointObservation } from "./endpoint.js";
import { nameOfDisk } from "./names.js";
import { displayOf, hostProcesses, vmsOn } from "./processes.js";
import { sessionsOf } from "./sessions.js";
import {
  existingImage,
  filesOfDirectory,
  isImage,
  isPidAlive,
  mcpSourceOf,
  readFirstLine,
  readProperties,
  telemetryOf,
  type ImageFiles,
} from "./store.js";

/**
 * The images in scope, or the one named, with what runs them now: one look
 * at the store and one at the host's processes. It pings nothing and writes
 * nothing.
 */
export async function list(context: ImagesContext, name?: string): Promise<ImageInfo[]> {
  const images =
    name === undefined ? imagesInScope(context) : [existingImage(context, name)];
  if (images.length === 0) {
    return [];
  }
  const processes = await hostProcesses(context);
  return images.map((files) => describe(context, files, processes));
}

/** Where a forwarded call goes: the image, its endpoint, and whether it records its calls, as `list` says it. */
export interface Answering {
  name: string;
  endpoint: Endpoint;
  telemetry?: ImageTelemetry;
}

/**
 * The image a forwarded call goes to when the endpoint files alone can say:
 * the image named, or, naming none, the only image whose endpoint names a
 * live process, when that process is the VM an earlier look saw running the
 * image (`seen`, by image name). An endpoint without a pid, as an image on
 * Windows writes, is of the VM seen at its address: each start binds a port
 * of its own. Undefined whenever only the look `list`
 * takes can say, refusals included. Listing the host's processes reads every
 * process's command line, tens of milliseconds where there are many and most
 * of a second on Windows, which each call would pay; a VM keeps its pid and its endpoint while it runs.
 */
export function answeringFromEndpoints(
  context: ImagesContext,
  seen: ReadonlyMap<string, Endpoint>,
  name?: string,
): Answering | undefined {
  let images: ImageFiles[];
  try {
    images = name === undefined ? imagesInScope(context) : [existingImage(context, name)];
  } catch {
    return undefined;
  }
  const live: Array<{ files: ImageFiles; url: string; pid: number; telemetry?: ImageTelemetry }> = [];
  for (const files of images) {
    if (fs.existsSync(files.building)) {
      if (name !== undefined) {
        return undefined;
      }
      continue;
    }
    let text: string;
    try {
      text = fs.readFileSync(files.endpoint, "utf8");
    } catch {
      continue;
    }
    let handoff: EndpointHandoff;
    let properties: Record<string, string>;
    try {
      ({ handoff, properties } = readEndpointHandoff(text));
    } catch {
      return undefined;
    }
    const url = endpointUrl(handoff);
    const last = seen.get(files.name);
    const pid = handoff.pid ?? (last?.url === url ? last.pid : undefined);
    if (pid === undefined) {
      return undefined;
    }
    if (isPidAlive(pid)) {
      const said = telemetryOf(properties);
      const telemetry = imageTelemetry(
        { endpoint: { url, pid }, ...(said === undefined ? {} : { telemetry: said }) },
        telemetryOf(readProperties(files.created)),
      );
      live.push({ files, url, pid, ...(telemetry === undefined ? {} : { telemetry }) });
    }
  }
  if (live.length !== 1 || seen.get(live[0].files.name)?.pid !== live[0].pid) {
    return undefined;
  }
  const [only] = live;
  return {
    name: only.files.name,
    endpoint: { url: only.url, pid: only.pid },
    ...(only.telemetry === undefined ? {} : { telemetry: only.telemetry }),
  };
}

/** The images in scope, by name, those of the earlier scope among them. */
export function imagesInScope(context: ImagesContext): ImageFiles[] {
  const store = storeRoot(context.home);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(store, { withFileTypes: true });
  } catch {
    return [];
  }
  const inScope = (scope: string | undefined) =>
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ entry, name: nameOfDisk(entry.name, scope) }))
      .filter((item): item is { entry: fs.Dirent; name: string } => item.name !== undefined)
      .map(({ entry, name }) => filesOfDirectory(path.join(store, entry.name), name))
      .filter(isImage);
  const images = inScope(context.scope);
  if (context.earlierScope !== undefined) {
    // An image of this scope hides the earlier scope's of the same name.
    const names = new Set(images.map((files) => files.name.toLowerCase()));
    images.push(...inScope(context.earlierScope).filter((files) => !names.has(files.name.toLowerCase())));
  }
  return images.sort((left, right) => left.name.localeCompare(right.name));
}

export function describe(context: ImagesContext, files: ImageFiles, processes: readonly LauncherProcess[]): ImageInfo {
  const vms = vmsOn(files.imagePath, processes);
  const created = readProperties(files.created);
  const recorded = imageRecord(files);
  const template = recorded?.template?.name ?? created?.template;
  const pharoVersion = recorded?.pharoVersion;
  const mcp = mcpSourceOf(created?.mcp);
  const everyStart = readFirstLine(files.onStart) !== undefined;
  const observed = vms.length > 0 ? observeEndpoint(files, vms) : undefined;
  const telemetry = imageTelemetry(observed, telemetryOf(created));
  const { lastUsed, imageBytes } = usageOf(files);
  const sessions = sessionsOf(files, context.now());

  return {
    name: files.name,
    path: files.imagePath,
    state: stateOf(buildingState(context, files).state, observed),
    running: vms.length > 0,
    pids: vms.map((vm) => vm.pid),
    ...(vms.length > 0 ? { display: displayOf(vms[0]) } : {}),
    ...(observed && "endpoint" in observed ? { endpoint: observed.endpoint } : {}),
    ...(observed && "problem" in observed ? { endpointProblem: observed.problem } : {}),
    ...(template === undefined ? {} : { template }),
    ...(created?.from ? { from: created.from } : {}),
    ...(pharoVersion === undefined ? {} : { pharoVersion }),
    ...(mcp === undefined ? {} : { mcp: mcp.source === "script" && everyStart ? { ...mcp, everyStart: true } : mcp }),
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(lastUsed === undefined ? {} : { lastUsed }),
    ...(imageBytes === undefined ? {} : { imageBytes }),
    ...(created?.disposable === "true" ? { disposable: true as const } : {}),
    ...(sessions.length === 0 ? {} : { sessions }),
  };
}

/**
 * When it was last used, the later of its last start, when the start script
 * every start writes was written, and its last save, when its image file
 * was; and the size of its image file.
 */
function usageOf(files: ImageFiles): { lastUsed?: string; imageBytes?: number } {
  const image = statOf(files.imagePath);
  const times = [statOf(files.startScript), image].flatMap((stat) => (stat === undefined ? [] : [stat.mtimeMs]));
  return {
    ...(times.length === 0 ? {} : { lastUsed: new Date(Math.max(...times)).toISOString() }),
    ...(image === undefined ? {} : { imageBytes: image.size }),
  };
}

function statOf(file: string): fs.Stats | undefined {
  try {
    return fs.statSync(file);
  } catch {
    return undefined;
  }
}

/**
 * Whether the image records its calls: running, what its start said, else
 * what its create said. A server with no backend to record with, in an image
 * whose create said why it has none, is said by that reason, which says what
 * to do.
 */
export function imageTelemetry(
  observed: EndpointObservation | undefined,
  created: ImageTelemetry | undefined,
): ImageTelemetry | undefined {
  const started = observed !== undefined && "endpoint" in observed ? observed.telemetry : undefined;
  if (started === undefined) {
    return created;
  }
  return !started.on && started.reason === "no-backend" && created?.on === false && created.reason !== undefined
    ? created
    : started;
}

/**
 * A create still making the image wins whatever VM runs it: a script
 * create's own VM runs the image it prepares.
 */
function stateOf(building: ClaimState["state"], observed: EndpointObservation | undefined): ImageState {
  if (building !== "free") {
    return building === "held" ? "creating" : "unfinished";
  }
  if (observed === undefined) {
    return "stopped";
  }
  return "endpoint" in observed ? "running" : "starting" in observed ? "starting" : "unreachable";
}

/** What an image's directory records: the template it came from and its Pharo version. */
function imageRecord(files: ImageFiles): ImageRecord | undefined {
  const entry = readImageDirectory(path.dirname(files.dir), files.diskName);
  return entry === undefined ? undefined : readImageRecord(entry);
}
