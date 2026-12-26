import fs from "node:fs";
import * as texts from "../answers/texts.js";
import { PlexusError } from "../errors.js";
import { evaluationTool } from "../forward/index.js";
import { isForwardError } from "../forward/jsonRpc.js";
import type { LauncherProcess } from "../launcher/port.js";
import type { Endpoint, ImageToolResult, LaunchedVm, StopOptions, StopResult } from "../types.js";
import type { ImagesContext } from "./context.js";
import { buildingState } from "./claims.js";
import { stillBuilding } from "./create.js";
import { deleteImage } from "./delete.js";
import { endpointOf } from "./endpoint.js";
import { describe } from "./list.js";
import { takeProcessFailures } from "./processFailures.js";
import { hostProcesses, killFailureLines, killVms, vmsOn } from "./processes.js";
import type { KillGrace } from "../launcher/kill.js";
import { exists, imageFiles, imageIdentity, noSuchImage, readProperties, type ImageFiles } from "./store.js";

export type { StopResult } from "../types.js";

/**
 * The tool an image saves itself with and keeps running, which its MCP
 * server has from 4.8.0 on.
 */
const saveTool = "save";

/**
 * How an image's MCP server, in every release from 2.0.0 on, begins its
 * answer to a call of a tool it does not have.
 */
const missingToolAnswer = "No MCP tool named ";

/** What an image whose MCP server has no `saveTool` evaluates to save itself and quit. */
const saveAndQuitCode = "Smalltalk snapshot: true andQuit: true";

/**
 * What an image evaluates to quit without saving. Quitting runs what the
 * image does before it goes, such as sending the telemetry it still holds,
 * which a kill skips.
 */
const quitCode = "Smalltalk snapshot: false andQuit: true";

/**
 * How long a stop that does not save waits for the image to take the quit.
 * An image too busy to answer in that time is killed: a stop is often what
 * ends one that hangs.
 */
const quitAskMs = 2_000;

/** How long a stop tries again while another process holds the image, or a file of it. */
const heldWaitMs = 1_000;

/**
 * Stop the image without saving: it is asked to quit through its MCP server,
 * and every VM still running it after `quitWaitMs` is killed, as is one that
 * takes no calls. Asked to save, have the image save itself through its MCP
 * server first, and stop it once its image file was written; an image that
 * does not save is left running. Not running is not an error. A disposable
 * image is deleted once stopped, running or not, and refuses a save.
 *
 * It stops the VMs that run the image as it looks, and no other: one that
 * another process starts on the image meanwhile, or an image it makes under
 * the name, is left as it is.
 */
export async function stop(
  context: ImagesContext,
  name: string,
  options: StopOptions = {},
): Promise<StopResult> {
  if (options.launched !== undefined) {
    return stopLaunched(context, name, options.launched, options.kill);
  }
  const files = imageFiles(context, name);
  if (!exists(files.dir)) {
    throw noSuchImage(files);
  }
  // A VM a create runs is that create's: killed, the create fails and
  // removes the image.
  const building = buildingState(context, files);
  if (building.state === "held") {
    throw stillBuilding(files, building.holder);
  }
  const disposable = readProperties(files.created)?.disposable === "true";
  const identity = imageIdentity(files);
  if (disposable && options.save) {
    throw new PlexusError("invalid-arguments", texts.disposableNotSaved(name));
  }
  const deletes = disposable || options.delete === true;
  const processes = await hostProcesses(context);
  // Deleted while the host was looked at, and maybe made again: those VMs are another image's.
  if (imageIdentity(files) !== identity) {
    throw noSuchImage(files);
  }
  const vms = vmsOn(files.imagePath, processes);
  const answer = async (stopped: StopResult): Promise<StopResult> => {
    // Those of an image made meanwhile are not this one's.
    const processFailures = imageIdentity(files) === identity ? takeProcessFailures(context, name) : undefined;
    const told = { ...stopped, ...(processFailures === undefined ? {} : { processFailures }) };
    return deletes ? deleted(context, name, told, identity) : told;
  };
  if (vms.length === 0) {
    return answer({ name, killed: [] });
  }
  const stopping: Stopping = {
    files,
    processes,
    pids: vms.map((vm) => vm.pid),
    imagePath: vms[0].imagePath,
    identity,
    endpointAt: modifiedAt(files.endpoint),
  };
  if (options.save) {
    return answer(await saveAndStop(context, stopping));
  }
  return answer({ name, ...(await quitOrKill(context, stopping, options.kill)) });
}

/** What a stop is to stop, as it was when the stop looked: another process may start or make the image again since. */
interface Stopping {
  files: ImageFiles;
  processes: readonly LauncherProcess[];
  /** The VMs that ran the image. */
  pids: readonly number[];
  /** The image file they ran, as the process list spells it. */
  imagePath: string;
  identity: string | undefined;
  /** When the endpoint file was written: a start since writes another. */
  endpointAt: number | undefined;
}

/** Whether the image was deleted since, and maybe another made under its name. */
function isReplaced({ files, identity }: Stopping): boolean {
  return imageIdentity(files) !== identity;
}

/**
 * Removes the endpoint of the VMs stopped, and not one that a start wrote
 * since. The image has stopped whatever happens to that file: one that another
 * program holds, as Windows lets it, is left for the next start to remove.
 */
async function removeEndpoint(context: ImagesContext, { files, endpointAt }: Stopping): Promise<void> {
  for (const startedAt = context.now(); modifiedAt(files.endpoint) === endpointAt; await context.sleep(50)) {
    try {
      fs.rmSync(files.endpoint, { force: true });
      return;
    } catch {
      if (context.now() - startedAt >= heldWaitMs) {
        return;
      }
    }
  }
}

/**
 * Stops the VM a start of this process launched on a disposable image, and
 * deletes the image. The VM is killed first, by its own pid: the process
 * list, which a loaded machine is slow to give, only says whether another VM
 * runs the image, which then stays.
 */
async function stopLaunched(
  context: ImagesContext,
  name: string,
  vm: LaunchedVm,
  grace: Partial<KillGrace> = {},
): Promise<StopResult> {
  const killed = vm.runs() ? [vm.pid] : [];
  await vm.end(grace);
  // Another's delete or start that still saw the VM holds the image until it gives up.
  for (const startedAt = context.now(); ; await context.sleep(50)) {
    try {
      await deleteImage(context, name, vm.imageIdentity);
      return { name, killed, deleted: true };
    } catch (error) {
      const held = error instanceof PlexusError && error.code === "being-started";
      if (!held || context.now() - startedAt >= heldWaitMs) {
        throw error;
      }
    }
  }
}

/** A stop that deletes the image once its VMs are gone, as that of a disposable one does. */
async function deleted(context: ImagesContext, name: string, stopped: StopResult, identity?: string): Promise<StopResult> {
  await deleteImage(context, name, identity);
  return { ...stopped, deleted: true };
}

/**
 * Has the image quit, kills the VMs that run it still or did not take the
 * quit, and answers which it killed and whether it quit. Given `kill`, kills
 * them without asking, with those grace periods.
 */
async function quitOrKill(
  context: ImagesContext,
  stopping: Stopping,
  kill?: Partial<KillGrace>,
): Promise<{ killed: number[]; quit?: true }> {
  const { pids } = stopping;
  const quitters = kill === undefined ? await askToQuit(context, stopping) : undefined;
  const left = quitters === undefined ? [...pids] : await vmsLeftAfterQuit(context, stopping, quitters);
  if (isReplaced(stopping)) {
    // It quit and another deleted it: what is there now is not this stop's.
    return { killed: [], quit: true };
  }
  if (left.length > 0) {
    await killAndWait(context, stopping, left, kill);
  }
  await removeEndpoint(context, stopping);
  return { killed: left, ...(quitters !== undefined && left.length < pids.length ? { quit: true as const } : {}) };
}

/**
 * Has the image evaluate `quitCode`, and answers the VMs that took it, or
 * nothing when the image was not asked or did not take it. The connection
 * closing, an answer that is not an error, or no answer in time may each come
 * from a VM that is quitting; a call the image never got, or an error it
 * answered, did not quit it. Only an image that runs and wrote its endpoint is
 * asked, and not at an endpoint that a start wrote since.
 */
async function askToQuit(
  context: ImagesContext,
  { files, processes, endpointAt }: Stopping,
): Promise<number[] | undefined> {
  const row = describe(context, files, processes);
  if (row.state !== "running" || row.endpoint === undefined || modifiedAt(files.endpoint) !== endpointAt) {
    return undefined;
  }
  const endpoint = row.endpoint;
  try {
    const answer = await context.callTool(endpoint, "evaluate", { code: quitCode }, { minimumMs: quitAskMs, endsImage: true });
    if (answer.isError === true) {
      return undefined;
    }
  } catch (error) {
    const kind = isForwardError(error) ? error.kind : undefined;
    if (kind !== "closed" && kind !== "timeout") {
      return undefined;
    }
  }
  return endpoint.pid === undefined ? row.pids : [endpoint.pid];
}

/**
 * Waits up to `quitWaitMs` for the VMs that took the quit to go, and answers
 * the VMs to stop that still run the image then: those beside them, and those
 * that took it but did not go.
 */
async function vmsLeftAfterQuit(
  context: ImagesContext,
  stopping: Stopping,
  quitters: readonly number[],
): Promise<number[]> {
  const startedAt = context.now();
  for (;;) {
    const running = await vmsStillRunning(context, stopping);
    if (!running.some((pid) => quitters.includes(pid)) || context.now() - startedAt >= context.quitWaitMs) {
      return running;
    }
    await context.sleep(context.pollMs);
  }
}

/** Those of the VMs to stop that still run the image. */
async function vmsStillRunning(context: ImagesContext, { files, pids }: Stopping): Promise<number[]> {
  return vmsOn(files.imagePath, await hostProcesses(context))
    .map((vm) => vm.pid)
    .filter((pid) => pids.includes(pid));
}

async function killAndWait(
  context: ImagesContext,
  { files, imagePath }: Stopping,
  pids: readonly number[],
  grace?: Partial<KillGrace>,
): Promise<void> {
  // A VM the launcher would not kill is still there, and waiting for it to
  // go would only hide why.
  const failures = await killVms(context, pids, { imagePath, ...(grace === undefined ? {} : { grace }) });
  if (failures.length > 0) {
    const survivors = failures.map((failure) => failure.pid);
    throw new PlexusError(
      "stop-failed",
      [`Image ${files.name} still runs as pid ${survivors.join(", ")}.`, ...killFailureLines(failures)].join("\n"),
      { pids: survivors },
    );
  }

  const startedAt = context.now();
  for (;;) {
    const survivors = vmsOn(files.imagePath, await hostProcesses(context))
      .map((vm) => vm.pid)
      .filter((pid) => pids.includes(pid));
    if (survivors.length === 0) {
      return;
    }
    if (context.now() - startedAt >= context.stopWaitMs) {
      throw new PlexusError(
        "stop-failed",
        `Image ${files.name} still runs as pid ${survivors.join(", ")} after being killed.`,
        { pids: survivors },
      );
    }
    await context.sleep(context.pollMs);
  }
}

/**
 * The save is the image's own, with its `saveTool`, which keeps it running:
 * once its image file was written, it is stopped as a stop that does not save
 * stops it, and a kill then loses nothing. An image that answers the save
 * with an error did not save, and is left running with its changes. An image
 * whose MCP server has no `saveTool` evaluates `saveAndQuitCode` instead.
 * Whether it saved is read from the image file, whose modification time
 * moves.
 */
async function saveAndStop(
  context: ImagesContext,
  stopping: Stopping,
): Promise<StopResult> {
  const { files, processes } = stopping;
  const name = files.name;
  const row = describe(context, files, processes);
  if (row.state === "unreachable") {
    throw new PlexusError(
      "no-endpoint",
      texts.saveTakesNoCalls(name, row.pids, row.endpointProblem ?? "it wrote no endpoint"),
      { pids: row.pids },
    );
  }
  // An image still being created or starting is refused as a call to it is.
  const endpoint = endpointOf(row);
  const before = modifiedAt(files.imagePath);
  const saved = await askToSave(context, endpoint);
  if (isReplaced(stopping)) {
    throw noSuchImage(files);
  }
  if (saved === "saved") {
    if (modifiedAt(files.imagePath) === before) {
      throw new PlexusError(
        "save-failed",
        texts.notSaved(name, `${saveTool} answered, but the image file was not written`),
        { pids: row.pids },
      );
    }
    return { name, killed: (await quitOrKill(context, stopping)).killed, saved: true };
  }
  const asked = saved === "no-save-tool" ? await askToSaveAndQuit(context, endpoint) : saved;
  return stopOnceSaved(context, stopping, endpoint.pid === undefined ? row.pids : [endpoint.pid], before, asked);
}

/** What came of asking the image to save: how long its VM may take to exit, or why it did not take the save. */
type SaveAsked = { exitWaitMs: number } | { notTaken: string };

/**
 * Has the image save itself with `saveTool`, and says what came of it. An
 * image whose MCP server has no such tool answers that it has none, or, from
 * a release older than those that answer so, a JSON-RPC error. A call left
 * unanswered for the whole wait gets no more, and any other failure is the
 * image not taking the save; either may come from a VM that has gone.
 */
async function askToSave(context: ImagesContext, endpoint: Endpoint): Promise<"saved" | "no-save-tool" | SaveAsked> {
  try {
    const answer = await context.callTool(endpoint, saveTool, {}, { minimumMs: context.saveWaitMs });
    if (answer.isError !== true) {
      return "saved";
    }
    const line = firstLine(answer);
    if (line?.startsWith(missingToolAnswer)) {
      return "no-save-tool";
    }
    return { notTaken: line === undefined ? `${saveTool} answered an error with no text` : `${saveTool} answered "${line}"` };
  } catch (error) {
    const kind = isForwardError(error) ? error.kind : undefined;
    if (kind === "answered") {
      return "no-save-tool";
    }
    return kind === "timeout" ? { exitWaitMs: 0 } : { notTaken: notTakenReason(error) };
  }
}

/**
 * Waits for the VMs that were asked to save to go, then kills those beside
 * them, which a stop would kill. Whatever came of the call, a VM that has
 * gone has stopped, so the host is looked at before an image is said to run.
 */
async function stopOnceSaved(
  context: ImagesContext,
  stopping: Stopping,
  savers: readonly number[],
  before: number | undefined,
  asked: SaveAsked,
): Promise<StopResult> {
  const { files } = stopping;
  const name = files.name;
  const startedAt = context.now();
  let left: number[];
  for (;;) {
    const running = await vmsStillRunning(context, stopping);
    if (!running.some((pid) => savers.includes(pid))) {
      left = running;
      break;
    }
    if ("notTaken" in asked) {
      throw new PlexusError("save-failed", texts.notSaved(name, asked.notTaken), { pids: running });
    }
    if (context.now() - startedAt >= asked.exitWaitMs) {
      throw new PlexusError(
        "save-failed",
        texts.saveTimedOut(name, Math.round(context.saveWaitMs / 1000), modifiedAt(files.imagePath) !== before),
        { pids: running },
      );
    }
    await context.sleep(context.pollMs);
  }

  if (isReplaced(stopping)) {
    throw noSuchImage(files);
  }
  if (left.length > 0) {
    await killAndWait(context, stopping, left);
  }
  await removeEndpoint(context, stopping);
  if (modifiedAt(files.imagePath) === before) {
    throw new PlexusError("stopped-unsaved", texts.stoppedUnsaved(name));
  }
  return { name, killed: left, saved: true };
}

/**
 * Has the image evaluate `saveAndQuitCode` with the tool it lists for
 * evaluating, and says what came of it. Its VM quits in the middle of the
 * call, so only the connection closing, or an answer that is not an error,
 * can come from a VM that is quitting, and it gets the whole wait. A call
 * left unanswered for the whole wait gets no more. Anything else is the
 * image not taking the save.
 */
async function askToSaveAndQuit(context: ImagesContext, endpoint: Endpoint): Promise<SaveAsked> {
  let tool: string | undefined;
  try {
    tool = evaluationTool(await context.listTools(endpoint));
  } catch (error) {
    return { notTaken: notTakenReason(error) };
  }
  if (tool === undefined) {
    return { notTaken: "it lists no evaluate tool, so it cannot save" };
  }
  try {
    const answer = await context.callTool(endpoint, tool, { code: saveAndQuitCode }, { minimumMs: context.saveWaitMs, endsImage: true });
    if (answer.isError === true) {
      const line = firstLine(answer);
      return { notTaken: line === undefined ? `${tool} answered an error with no text` : `${tool} answered "${line}"` };
    }
  } catch (error) {
    const kind = isForwardError(error) ? error.kind : undefined;
    if (kind === "timeout") {
      return { exitWaitMs: 0 };
    }
    if (kind !== "closed") {
      return { notTaken: notTakenReason(error) };
    }
  }
  return { exitWaitMs: context.saveWaitMs };
}

/**
 * Why the image did not take a call it was sent, or never got, in the words
 * of the answers rather than the socket's or the parser's.
 */
function notTakenReason(error: unknown): string {
  if (!isForwardError(error)) {
    return unreadable;
  }
  switch (error.kind) {
    case "no-handshake":
    case "timeout":
      return `it did not answer within ${Math.round(error.waitedMs / 1000)} s`;
    case "refused":
      return "it refused the connection";
    case "closed":
      return "it closed the connection";
    case "answered":
      return `it answered ${error.message.replace(/\.$/, "")}`;
    default:
      return unreadable;
  }
}

const unreadable = "it gave no answer an MCP client can read";

/** The first line of a tool's text answer, or nothing for an answer with no text. */
function firstLine(result: ImageToolResult): string | undefined {
  const part = result.content.find((each) => each.type === "text");
  const line = typeof part?.text === "string" ? part.text.trim().split(/\r\n|\n|\r/)[0].trim() : "";
  return line === "" ? undefined : line;
}

/** When the file was last written, or nothing for a file that is not there. */
function modifiedAt(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}
