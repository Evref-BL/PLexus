/**
 * How PLexus makes and runs its images: the template catalog, the images of
 * the store, their VMs and their processes, all on the home's profile.
 *
 * PLexus follows what Pharo Launcher's maintainers publish (the catalog, the
 * VMs of files.pharo.org, the layout of an image directory) and runs none of
 * the launcher's code.
 */
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { tmpRoot } from "../home.js";
import { isPidAlive, ownedName } from "../images/store.js";
import { lookAtArchives, type ArchiveLook } from "./archives.js";
import { findTemplate, hasCatalog, readCatalog, updateCatalog } from "./catalog.js";
import { createImageFromTemplate } from "./create.js";
import { currentBuild } from "./download.js";
import { processesOfImages, scanImages } from "./imageStore.js";
import { defaultKillGrace, endTree, StartedVms, type KillGrace } from "./kill.js";
import { startImage } from "./launch.js";
import { removeLaunchLogs } from "./launchLogs.js";
import type {
  Catalog,
  CatalogTemplate,
  CreateImageInput,
  LaunchReport,
  LauncherProcess,
  LauncherResult,
  StartImageInput,
  StartImageResult,
} from "./models.js";
import { listNativeProcesses } from "./processTools.js";
import { homeProfile, homeTemplateSources } from "./profile.js";
import { vmRenewalHint } from "./vmRenewal.js";

export type { LauncherProcess, LauncherResult, StartImageResult } from "./models.js";

/** What PLexus asks of its launcher. Tests give a fake one. */
export interface LauncherPort {
  /**
   * The template catalog: the one the home keeps, fetched first when it has
   * none or `refresh` asks for the current one. A refresh that fails keeps
   * the list the home has.
   */
  catalog(input?: { refresh?: boolean }): Promise<LauncherResult<Catalog>>;
  /**
   * Makes an image from a template of the catalog, fetched again when it
   * lacks it, and says which build of the template's archive it got, when
   * the server said.
   */
  createImage(input: CreateImageInput): Promise<LauncherResult<{ build?: string }>>;
  /**
   * Which build of a template's archive its server has now, as `createImage`
   * says one; undefined when the catalog kept has no such template or the
   * server does not answer.
   */
  templateBuild(input: { template: string; category: string }): Promise<string | undefined>;
  /**
   * What the servers of these templates' archives say of them, in the same
   * order, within a second or so: nothing of one that takes longer.
   */
  templateArchives(templates: readonly CatalogTemplate[]): Promise<ArchiveLook[]>;
  startImage(input: StartImageInput): Promise<StartImageResult>;
  /** Deletes the logs of a deleted image's starts. */
  deleteLaunchLogs(input: { image: string }): Promise<void>;
  /** The VMs running an image of the store. */
  listProcesses(): Promise<LauncherResult<{ processes: LauncherProcess[] }>>;
  /**
   * Whether a VM on this host runs this image file, wherever it is: read from
   * the process list, never acted on.
   */
  runsImageFile(imagePath: string): Promise<boolean>;
  /**
   * Kills a VM among those `listProcesses` sees, or one this port started,
   * then the processes it started: each asked to stop first, killed outright
   * once its grace has passed, the port's unless given. Given `imagePath`,
   * a VM the port did not start and that runs that image no more is gone,
   * whatever has its pid.
   */
  killProcess(input: { pid: number; imagePath?: string; grace?: Partial<KillGrace> }): Promise<LauncherResult>;
  /** The VM a detached start of this port started, by its pid. */
  startedVm(pid: number): StartedVm;
}

/** A VM a port started, with what it started: never another process that got its pid since. */
export interface StartedVm {
  /** Whether the VM runs: what it started may outlive it. */
  runs(): boolean;
  /** Ends what is left, asked to stop first, without a look at the process list. */
  end(grace: Partial<KillGrace>): Promise<void>;
  /** Kills what is left outright, before it returns. */
  killNow(): void;
}

// Downloading a template, or a start that waits while an image loads MCP and
// saves, takes minutes.
export const longCommandTimeoutMs = 60 * 60_000;

export function openLauncherPort(
  home: string,
  options: Partial<KillGrace> = {},
): LauncherPort {
  const grace: KillGrace = { ...defaultKillGrace, ...options };
  const profile = homeProfile(home);
  const sources = homeTemplateSources(home);
  const staging = () => ownedName(path.join(tmpRoot(home), "launcher-"));

  const catalog: LauncherPort["catalog"] = async (input = {}) => {
    if (input.refresh === true || !hasCatalog(sources)) {
      try {
        await updateCatalog(sources, staging());
      } catch (error) {
        return failed(`Could not fetch the template catalog: ${message(error)}`);
      }
    }
    try {
      return { ok: true, data: readCatalog(fs.readFileSync(sources, "utf8")) };
    } catch (error) {
      return failed(`Could not read the template catalog ${sources}: ${message(error)}`);
    }
  };

  // The VMs this port started: a failed start kills its own even when the
  // process list does not show it on the image.
  const started = new StartedVms();

  const listProcesses: LauncherPort["listProcesses"] = async () => {
    try {
      const images = scanImages(profile.imagesDir);
      const processes = images.length === 0 ? [] : processesOfImages(images, await listNativeProcesses());
      // One that ended since the system listed it runs nothing.
      return { ok: true, data: { processes: processes.filter(({ pid }) => isPidAlive(pid)) } };
    } catch (error) {
      return failed(`Could not list the processes: ${message(error)}`);
    }
  };

  // A process list that cannot be read says nothing runs it: the copy then
  // warns of nothing, and still refuses one saved while it was copied.
  const runsImageFile: LauncherPort["runsImageFile"] = async (imagePath) => {
    const entry = { name: path.basename(imagePath, ".image"), directory: path.dirname(imagePath), imagePath };
    try {
      return processesOfImages([entry], await listNativeProcesses()).length > 0;
    } catch {
      return false;
    }
  };

  return {
    catalog,
    runsImageFile,
    createImage: async (input) => {
      let template: CatalogTemplate | undefined;
      for (const refresh of [false, true]) {
        const current = await catalog({ refresh });
        if (!current.ok || current.data === undefined) {
          return failed(current.diagnostic ?? "Could not read the template catalog.");
        }
        template = findTemplate(current.data, input.template, input.category);
        if (template !== undefined) {
          break;
        }
      }
      if (template === undefined) {
        return failed(`The catalog has no template ${input.template} in ${input.category}.`);
      }
      try {
        const { build } = await createImageFromTemplate(profile.imagesDir, input.image, template, staging());
        return build === undefined ? { ok: true } : { ok: true, data: { build } };
      } catch (error) {
        return failed(`Could not create ${input.image} from ${template.name}: ${message(error)}`);
      }
    },
    templateBuild: async (input) => {
      const current = await catalog();
      const template = current.data === undefined ? undefined : findTemplate(current.data, input.template, input.category);
      return template === undefined ? undefined : currentBuild(template.url);
    },
    templateArchives: (templates) => lookAtArchives(templates),
    startImage: async (input) => {
      const result = await startImage(profile, input, {
        staging,
        timeoutMs: longCommandTimeoutMs,
        ...grace,
        // Once it ended, its pid may be another program's.
        onExit: (pid) => started.ended(pid),
      });
      if (result.launch?.pid !== undefined) {
        started.started(result.launch.pid);
      }
      return result;
    },
    deleteLaunchLogs: async (input) => removeLaunchLogs(profile.logsDir, profile.imagesDir, input.image),
    listProcesses,
    killProcess: async ({ pid, imagePath, grace: given }) => {
      if (!started.runs(pid)) {
        const listed = await listProcesses();
        if (!listed.ok) {
          return failed(listed.diagnostic ?? "Could not list the processes.");
        }
        const vm = listed.data?.processes.find((process) => process.pid === pid);
        if (imagePath !== undefined && vm?.imagePath !== imagePath) {
          // It is gone, and its pid may be another's.
          return { ok: true };
        }
        if (vm === undefined) {
          return failed(`No VM of an image of the store has pid ${pid}.`);
        }
      }
      try {
        await endTree(pid, { ...grace, ...given });
        return { ok: true };
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH"
          ? { ok: true }
          : failed(`Could not kill pid ${pid}: ${message(error)}`);
      }
    },
    startedVm: (pid) => {
      const vm = started.vm(pid);
      return { runs: () => vm.runs(), end: (grace) => vm.end(grace), killNow: () => vm.killNow() };
    },
  };
}

function failed(diagnostic: string): LauncherResult<never> {
  return { ok: false, diagnostic };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const failureDetailLength = 500;

function trimmed(text: string): string {
  const value = text.trim();
  return value.length > failureDetailLength ? `${value.slice(0, failureDetailLength)}…` : value;
}

/**
 * What went wrong, trimmed. A start whose VM stopped with its own
 * fatal-error report also says how to renew that VM.
 */
export function failureMessage(result: { diagnostic?: string; launch?: LaunchReport }): string {
  const message = trimmed(result.diagnostic ?? "") || "It failed without saying why.";
  const output = result.launch?.output;
  const renewal = output ? vmRenewalHint(`${output.stdout}\n${output.stderr}`, result.launch!) : undefined;
  return renewal ? `${message}\n${renewal}` : message;
}

/** The VM a detached start started. */
export function launchedPid(result: StartImageResult): number | undefined {
  return result.launch?.pid;
}

/**
 * What a waited start's VM printed of why it stopped. The error Pharo stopped
 * on, with the top of its stack, when it printed one: the stack is longer than
 * what is kept, so the output's end would show only the bottom of it. Else the
 * end of its errors, then of its output, each trimmed like a diagnostic.
 */
export function launchOutputExcerpt(result: StartImageResult): string[] {
  const output = result.launch?.output;
  if (!output) {
    return [];
  }
  const error = printedError(output.stderr);
  if (error !== undefined) {
    return [`It printed:\n${error}`];
  }
  const streams: Array<[string, string]> = [
    ["Its error output ends with:", output.stderr],
    ["Its output ends with:", output.stdout],
  ];
  return streams.flatMap(([label, text]) => {
    const value = plain(text);
    if (!value) {
      return [];
    }
    const tail = value.length > failureDetailLength ? `…${value.slice(-failureDetailLength)}` : value;
    return [`${label}\n${tail}`];
  });
}

// Pharo, from 9 to 15, prints an unhandled error in red, then its stack. A
// warning it resumed starts in red too, and turns yellow at once.
const errorStart = /\u001b\[31m(?!\u001b)/g;
const printedErrorLength = 1_000;

/** The errors in what Pharo wrote to its error output, from the first when they are short, else the last. */
function printedError(stderr: string): string | undefined {
  const starts = [...stderr.matchAll(errorStart)].map((match) => match.index);
  if (starts.length === 0) {
    return undefined;
  }
  const all = plain(stderr.slice(starts[0]));
  const text = all.length <= printedErrorLength ? all : plain(stderr.slice(starts.at(-1)));
  return text.length > printedErrorLength
    ? `${text.slice(0, printedErrorLength).replace(/\n[^\n]*$/, "")}\n…`
    : text || undefined;
}

/** A terminal's text without its colours, its lines ended as here. */
function plain(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, "\n").trim();
}

/** The log files a detached start writes the VM's output to. */
export function launchLogPaths(result: StartImageResult): string[] {
  const logs = result.launch?.logs;
  return logs ? [...new Set([logs.stdout, logs.stderr])] : [];
}

/**
 * What a detached start's logs say about a VM that stopped: the renewal hint
 * when it stopped with its own fatal-error report, or nothing.
 */
export function exitedLaunchHint(result: StartImageResult, logPaths: readonly string[]): string | undefined {
  return result.launch ? vmRenewalHint(logPaths.map(logTail).join("\n"), result.launch) : undefined;
}

// The end of a log, where a VM that stopped wrote why. A log that is gone says
// nothing.
function logTail(logPath: string): string {
  const tailLength = 64 * 1024;
  try {
    const size = fs.statSync(logPath).size;
    const descriptor = fs.openSync(logPath, "r");
    try {
      const length = Math.min(size, tailLength);
      const buffer = Buffer.alloc(length);
      fs.readSync(descriptor, buffer, 0, length, size - length);
      return buffer.toString("utf8");
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {
    return "";
  }
}
