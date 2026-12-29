import fs from "node:fs";
import * as texts from "../answers/texts.js";
import { PlexusError } from "../errors.js";
import { isAccessViolation } from "../launcher/launchLogs.js";
import {
  exitedLaunchHint,
  launchedPid,
  failureMessage,
  launchLogPaths,
  type LauncherProcess,
  type StartImageResult,
} from "../launcher/port.js";
import type { Endpoint, ImageTelemetry, StartOptions, StartResult } from "../types.js";
import { buildingState, readClaim, takeClaim, type ClaimHolder } from "./claims.js";
import type { ImagesContext } from "./context.js";
import { stillBuilding } from "./create.js";
import { callSent, crashEndedOn, endSince, type ImageEnd } from "./end.js";
import { observeEndpoint } from "./endpoint.js";
import { imageTelemetry } from "./list.js";
import { localLink } from "./localLinks.js";
import { processFailuresText, takeProcessFailures } from "./processFailures.js";
import { displayOf, hostProcesses, killFailureLines, killVms, vmsOn } from "./processes.js";
import { startScript } from "./scripts.js";
import {
  errorCode,
  existingImage,
  imageIdentity,
  isPidAlive,
  noSuchImage,
  readProperties,
  telemetryOf,
  type ImageFiles,
} from "./store.js";

const defaultStartTimeoutMs = 300_000;

/**
 * How long a VM without a window may run before it reaches the start script.
 * A start needs a second or two for it; a VM that hangs as it starts never
 * gets there.
 */
const reachScriptMs = 60_000;

/**
 * How many times an image is started again on Windows when its VM crashes
 * before it reaches the start script. The VM numbers the network session of each run
 * with the time in seconds plus its `clock()`, which on Windows counts the
 * milliseconds it has run: a run a few seconds after another may get the same
 * number. An image saved while its MCP server runs holds the server's open
 * socket. With the same number, the VM takes that socket of the other run for
 * one of its own, and follows its pointer, which means nothing now. About one
 * start in ten soon after another ends so, and each has its own chance.
 * Nothing shows that a new start helps on another system: a crash there is
 * told at once.
 */
export const crashStarts = 3;

export type { StartResult } from "../types.js";

/**
 * Launch the image with the start script and wait until its MCP server
 * answers, or fail as soon as the VM reports a failure or exits. An image
 * whose server already answers is what a start is for, and is answered as
 * it is (`alreadyRunning`); one a VM runs that does not answer is refused.
 * A VM that hangs before it reaches the start script is ended, and the image
 * started once more, when the time left allows it as long. On Windows, an
 * image whose VM crashes before then is started again too, a few times: that VM
 * has gone, and ran nothing of PLexus's. Either is said (`startedAgain`).
 * Nothing is recorded: the next look at the host is what says it runs, and
 * whether it records its calls.
 */
export async function start(
  context: ImagesContext,
  name: string,
  options: StartOptions = {},
): Promise<StartResult> {
  const startedAt = context.now();
  const display = options.display ?? "headless";
  const timeoutMs = options.timeoutMs ?? defaultStartTimeoutMs;
  if (display !== "headless" && display !== "interactive") {
    throw new PlexusError("invalid-arguments", `display is headless or interactive, not ${String(display)}.`);
  }
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
    throw new PlexusError("invalid-arguments", `timeoutMs is a positive number of milliseconds, not ${String(timeoutMs)}.`);
  }
  const files = existingImage(context, name);
  const building = buildingState(context, files);
  if (building.state === "held") {
    throw stillBuilding(files, building.holder);
  }
  if (building.state === "stale") {
    throw new PlexusError("building", texts.neverFinished(name));
  }

  const identity = options.imageIdentity ?? imageIdentity(files);
  const release = await takeLaunchLock(context, files, timeoutMs, startedAt);
  try {
    // Deleted while the lock was waited for, and made again: another image.
    if (imageIdentity(files) !== identity) {
      throw noSuchImage(files);
    }
    // Under the lock: a start that looked before another released it would
    // find no VM yet, and launch a second one on the same file.
    const running = vmsOn(files.imagePath, await hostProcesses(context));
    if (running.length > 0) {
      const observed = observeEndpoint(files, running);
      if (!("endpoint" in observed)) {
        throw notAnswering(files, running, observed);
      }
      const telemetry = imageTelemetry(observed, telemetryOf(readProperties(files.created)));
      return {
        name,
        pids: running.map((vm) => vm.pid),
        endpoint: observed.endpoint,
        display: displayOf(running[0]),
        seconds: Math.round((context.now() - startedAt) / 100) / 10,
        ...(telemetry === undefined ? {} : { telemetry }),
        alreadyRunning: true,
      };
    }

    // The launch removes what the last run left.
    const processFailures = takeProcessFailures(context, name);
    const launching = { startedAt, timeoutMs, display };
    let hung = false;
    let crashes = 0;
    let outcome: WaitOutcome;
    for (;;) {
      outcome = await launchOnce(context, files, options, { ...launching, mayStartAgain: display === "headless" && !hung });
      if ("hung" in outcome) {
        hung = true;
      } else if (
        "crashed" in outcome &&
        crashes < crashStarts &&
        context.now() - startedAt < timeoutMs &&
        options.givenUp?.() !== true
      ) {
        crashes += 1;
      } else {
        break;
      }
    }
    if (!("endpoint" in outcome)) {
      throw new PlexusError(
        "start-failed",
        [
          "crashed" in outcome ? outcome.crashed : outcome.failure,
          ...(hung ? [texts.startedAgain()] : []),
          ...(crashes > 0 ? [texts.vmCrashedAtStart(crashes)] : []),
          ...(processFailures === undefined ? [] : [processFailuresText(name, processFailures, true)]),
        ].join("\n"),
      );
    }
    const telemetry = imageTelemetry(outcome, telemetryOf(readProperties(files.created)));
    return {
      name,
      pids: outcome.pids,
      endpoint: outcome.endpoint,
      display,
      seconds: Math.round((context.now() - startedAt) / 100) / 10,
      ...(telemetry === undefined ? {} : { telemetry }),
      ...(hung || crashes > 0 ? { startedAgain: true as const } : {}),
      ...(crashes > 0 ? { vmCrashes: crashes } : {}),
      ...(processFailures === undefined ? {} : { processFailures }),
    };
  } finally {
    await release();
  }
}

/**
 * Launch one VM and wait for its server. Whatever comes of it but an endpoint
 * leaves no VM of its own behind; one that cannot be killed is a failure, so
 * that no second VM is launched beside it.
 */
async function launchOnce(
  context: ImagesContext,
  files: ImageFiles,
  options: StartOptions,
  launching: { startedAt: number; timeoutMs: number; display: "headless" | "interactive"; mayStartAgain: boolean },
): Promise<WaitOutcome> {
  const { startedAt, timeoutMs, display, mayStartAgain } = launching;
  for (const left of [files.endpoint, files.startStatus, files.commits, files.processFailures, files.processFailuresTold]) {
    // Tries again while another program holds the file, as Windows lets it.
    await fs.promises.rm(left, { force: true, maxRetries: 5 });
  }
  const link = localLink(context.home, files.dir);
  fs.writeFileSync(
    files.startScript,
    startScript({ telemetry: context.telemetry, ...(link === undefined ? {} : { localLink: link }) }),
    "utf8",
  );

  const before = callSent(context, files.name);
  const launch = await context.launcher().startImage({
    image: files.diskName,
    detached: true,
    displayMode: display,
    script: files.startScript,
    // A VM installed first takes from the start's time, so that the lock,
    // which outlasts that time, still holds when the VM runs.
    timeoutMs: Math.max(1, timeoutMs - (context.now() - startedAt)),
  });
  if (!launch.ok) {
    return { failure: failureMessage(launch), pids: [] };
  }
  // The VM this start started, which the process list may not show on this
  // image (a path it cannot read back), and which a failed start must not
  // leave running unseen.
  const launched = launchedPid(launch);
  const vm = launched === undefined ? undefined : context.launcher().startedVm(launched);
  if (launched !== undefined && vm !== undefined) {
    options.onLaunch?.({
      ...vm,
      pid: launched,
      disposable: readProperties(files.created)?.disposable === "true",
      imageIdentity: imageIdentity(files) ?? "",
    });
  }
  const killOnFailure = (pids: readonly number[]) =>
    killVms(context, [
      ...new Set([
        ...pids,
        ...(launched !== undefined && isPidAlive(launched) ? [launched] : []),
      ]),
    ]);

  let outcome: WaitOutcome;
  try {
    outcome = await waitForEndpoint(context, files, {
      timeoutMs,
      startedAt,
      launch,
      logs: launchLogPaths(launch),
      givenUp: () => options.givenUp?.() === true,
      ended: () => vm?.runs() === false,
      end: () => endSince(context, files.name, launch.launch?.logs?.stderr, before),
      mayStartAgain,
    });
  } catch (error) {
    await killOnFailure([]);
    throw error;
  }
  if ("endpoint" in outcome) {
    return outcome;
  }
  const failures = await killOnFailure(outcome.pids);
  if (failures.length === 0) {
    return outcome;
  }
  const failure = "hung" in outcome ? outcome.hung : "crashed" in outcome ? outcome.crashed : outcome.failure;
  return { failure: [failure, ...killFailureLines(failures)].join("\n"), pids: outcome.pids };
}

/** A VM runs the image and takes no calls yet, or never will through PLexus. */
function notAnswering(
  files: ImageFiles,
  vms: readonly LauncherProcess[],
  observed: { starting: true } | { problem: string },
): PlexusError {
  const pids = vms.map((vm) => vm.pid);
  const message =
    "starting" in observed ? texts.starting(files.name, pids) : texts.takesNoCalls(files.name, pids, observed.problem);
  return new PlexusError("starting" in observed ? "starting" : "no-endpoint", message, { pids });
}

/**
 * The endpoint that answered and what its start said of telemetry, or why the
 * start failed and which VMs ran then: `hung` when they never reached the
 * start script and the image may be started once more, `crashed` when Windows
 * ended its VM on a crash before it did.
 */
type WaitOutcome =
  | { endpoint: Endpoint; telemetry?: ImageTelemetry; pids: number[] }
  | { failure: string; pids: number[] }
  | { hung: string; pids: number[] }
  | { crashed: string; pids: number[] };

async function waitForEndpoint(
  context: ImagesContext,
  files: ImageFiles,
  launch: {
    timeoutMs: number;
    startedAt: number;
    launch: StartImageResult;
    logs: string[];
    givenUp: () => boolean;
    /** Whether the VM launched has ended, as the system told this process. */
    ended: () => boolean;
    /** What is known of its end. */
    end: () => Promise<ImageEnd>;
    mayStartAgain: boolean;
  },
): Promise<WaitOutcome> {
  const logLine = launch.logs.length > 0 ? `\nVM logs: ${launch.logs.join(", ")}` : "";
  const launchedAt = context.now();
  let sawVm = false;
  let reached = false;

  for (;;) {
    // The host first: a VM that wrote its failure and exited between the two
    // looks is then caught by the status, not reported as a silent exit.
    const vms = vmsOn(files.imagePath, await hostProcesses(context));
    const pids = vms.map((vm) => vm.pid);
    const ended = launch.ended();
    const elapsed = context.now() - launch.startedAt;
    const running = context.now() - launchedAt;

    const status = readProperties(files.startStatus);
    if (status?.status === "failed") {
      return {
        failure: `Image ${files.name} failed to start: ${status.message || "it gave no message"}${logLine}`,
        pids,
      };
    }

    if (vms.length > 0) {
      sawVm = true;
      const observed = observeEndpoint(files, vms);
      if ("endpoint" in observed && (await context.ping(observed.endpoint))) {
        return { ...observed, pids };
      }
    }
    // The script says so first of all, and an endpoint is its last word.
    reached ||= status !== undefined || fs.existsSync(files.endpoint);
    if (vms.length === 0 && (sawVm || ended || running >= context.vmAppearMs)) {
      const end = await launch.end().catch((): ImageEnd => ({}));
      const hint = exitedLaunchHint(launch.launch, launch.logs);
      const failure = `${texts.exitedDuringStart(files.name, reached, endKnown(end))}${logLine}${hint ? `\n${hint}` : ""}`;
      return !reached && isAccessViolation(end.vm) ? { crashed: failure, pids } : { failure, pids };
    }

    if (elapsed >= launch.timeoutMs) {
      return {
        failure: `${texts.didNotStart(files.name, Math.round(launch.timeoutMs / 1000), reached)}${logLine}`,
        pids,
      };
    }
    // Only with as long left for the next one: a start that is merely slow
    // then still has the time it needed.
    const hung = !reached && running >= reachScriptMs && launch.timeoutMs - elapsed >= reachScriptMs;
    if (hung && launch.mayStartAgain && !launch.givenUp()) {
      return { hung: `${texts.didNotStart(files.name, Math.round(elapsed / 1000), false)}${logLine}`, pids };
    }
    await context.sleep(context.pollMs);
  }
}

/** What is known of the end of a VM that never answered: its crash, else the error the image quit on, else how it ended. */
function endKnown(end: ImageEnd): string[] {
  const crashed = crashEndedOn(end);
  if (crashed !== undefined) {
    return [texts.crashReported(crashed.cause, crashed.file, end.vmError)];
  }
  if (end.error !== undefined) {
    return [texts.quitDuringStart(end.error.error.replace(/\.$/, ""))];
  }
  return [
    ...(end.vmError === undefined ? [] : [texts.vmFoundError(end.vmError.replace(/\.$/, ""))]),
    ...(end.vm === undefined ? [] : [texts.vmEnded(end.vm)]),
  ];
}

/** How long a launch lock holds: longer than any start it was taken for. */
function launchLockMs(timeoutMs: number): number {
  return timeoutMs + 60_000;
}

/**
 * Two starts of one image would launch two VMs on one file, so a start holds
 * the image's launch lock while it launches. A start another holds is waited
 * for, within this start's time: what it leaves running is then this one's
 * answer.
 */
async function takeLaunchLock(
  context: ImagesContext,
  files: ImageFiles,
  timeoutMs: number,
  startedAt: number,
): Promise<() => Promise<void>> {
  for (;;) {
    const taken = claimLaunch(context, files, timeoutMs);
    if ("release" in taken) {
      return taken.release;
    }
    if (context.now() - startedAt >= timeoutMs) {
      throw beingStarted(files, taken.heldBy, true);
    }
    await context.sleep(context.pollMs);
  }
}

/**
 * Takes the image's launch lock unless another holds it: a start's, or a
 * delete's, which no start may cross. An image gone meanwhile is refused.
 */
export function claimLaunch(
  context: ImagesContext,
  files: ImageFiles,
  timeoutMs = defaultStartTimeoutMs,
): ReturnType<typeof takeClaim> {
  try {
    // Not recursive: a delete that took the image away since it was found
    // must not get its directory back, empty, from a start.
    fs.mkdirSync(files.plexusDir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw noSuchImage(files);
    }
    if (errorCode(error) !== "EEXIST") {
      throw error;
    }
  }
  try {
    return takeClaim(context, files.launchLock, launchLockMs(timeoutMs));
  } catch (error) {
    throw errorCode(error) === "ENOENT" ? noSuchImage(files) : error;
  }
}

/** Who holds this image's launch lock now, if anyone does. */
export function launchHolder(context: ImagesContext, files: ImageFiles): ClaimHolder | undefined {
  const lock = readClaim(context, files.launchLock, launchLockMs(defaultStartTimeoutMs));
  return lock.state === "held" ? lock.holder : undefined;
}

export function beingStarted(files: ImageFiles, holder: ClaimHolder | undefined, outwaited = false): PlexusError {
  return new PlexusError(
    "being-started",
    (outwaited ? texts.startOutwaited : texts.beingStarted)(files.name, holder?.pid),
    holder ? { pid: holder.pid } : undefined,
  );
}
