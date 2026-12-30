/**
 * Starting an image: its VM, installed first when its slot is empty, run on
 * the image file, with the script given. A detached start writes the VM's
 * output to log files and answers at once; one that waits answers what the VM
 * wrote, once it ended.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readImageDirectory, readImageRecord } from "./imageStore.js";
import { defaultKillGrace, endTree, killTreeNow, type KillGrace } from "./kill.js";
import { launchLogPaths, pruneLaunchLogs, recordVmEnd, sweepLaunchLogs } from "./launchLogs.js";
import type { LaunchReport, StartImageInput, StartImageResult } from "./models.js";
import type { Profile } from "./profile.js";
import { ensureVm, imageVmId, vmKnows } from "./vms.js";

/**
 * What makes a VM report a crash in `crash.dmp` soon. It writes every frame
 * of every process unless told how many: a deep recursion then takes it from
 * ten seconds to more than a minute, and the call waits. Pharo's own log stops
 * at 200 frames too.
 */
function crashReportOptions(vmPath: string): string[] {
  return vmKnows(vmPath, "maxFramesToLog") ? ["--maxFramesToLog=200"] : [];
}

export async function startImage(
  profile: Profile,
  input: StartImageInput,
  options: {
    staging: () => string;
    timeoutMs: number;
    /** Told when a detached VM this start started ends. */
    onExit?: (pid: number) => void;
  } & Partial<WaitedGrace>,
): Promise<StartImageResult> {
  const startTime = Date.now();
  const entry = readImageDirectory(profile.imagesDir, input.image);
  if (entry === undefined) {
    return failed(`There is no image ${input.image} in ${profile.imagesDir}.`);
  }
  const image = readImageRecord(entry);
  const vmId = imageVmId(image);
  if (vmId === undefined) {
    return failed(
      image.architecture === "32"
        ? `${image.name} is a 32-bit image, which PLexus does not run.`
        : `Cannot tell which VM ${image.name} needs: neither its pharo.version, its meta-inf.ston, its template nor the name of its sources file gives a Pharo version.`,
    );
  }

  let vm: Awaited<ReturnType<typeof ensureVm>>;
  try {
    vm = await ensureVm(profile.vmsDir, vmId, options.staging(), input.timeoutMs);
  } catch (error) {
    return failed(`Could not install VM ${vmId}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const report: LaunchReport = {
    vmId,
    vmDirectory: vm.vmDirectory,
    vmUpdated: vm.installed,
  };
  const args = [
    ...(input.displayMode === "headless" ? ["--headless"] : []),
    ...(input.detached ? crashReportOptions(vm.vmPath) : []),
    entry.imagePath,
    ...(input.script ? ["eval", input.script] : []),
  ];
  const cwd = path.dirname(entry.imagePath);
  return input.detached
    ? runDetached(profile, entry.name, startTime, vm.vmPath, args, cwd, report, input.displayMode, options.onExit)
    : runWaited(vm.vmPath, args, cwd, report, {
        timeoutMs: options.timeoutMs,
        reach: input.reach,
        outputGraceMs: options.outputGraceMs ?? defaultOutputGraceMs,
        killGraceMs: options.killGraceMs ?? defaultKillGrace.killGraceMs,
        groupGraceMs: options.groupGraceMs ?? defaultKillGrace.groupGraceMs,
      });
}

// A detached child outlives this call, so the start answers once the system
// started it, or said why it could not.
async function runDetached(
  profile: Profile,
  imageName: string,
  startTime: number,
  command: string,
  args: string[],
  cwd: string,
  report: LaunchReport,
  displayMode: StartImageInput["displayMode"],
  onExit: ((pid: number) => void) | undefined,
): Promise<StartImageResult> {
  const logs = launchLogPaths(profile.logsDir, imageName, startTime);
  fs.mkdirSync(profile.logsDir, { recursive: true });
  const stdoutFd = fs.openSync(logs.stdoutPath, "a");
  let stderrFd: number | undefined;
  let result: StartImageResult;
  try {
    stderrFd = fs.openSync(logs.stderrPath, "a");
    let child: ReturnType<typeof spawn> | undefined;
    let failure: Error | undefined;
    try {
      child = spawn(command, args, {
        cwd,
        detached: true,
        stdio: ["ignore", stdoutFd, stderrFd],
        // Hidden, a Windows VM would hide the window an interactive start shows.
        windowsHide: displayMode === "headless",
      });
      const spawned = child;
      failure = await new Promise<Error | undefined>((resolve) => {
        spawned.once("spawn", () => resolve(undefined));
        spawned.once("error", resolve);
      });
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
    const pid = child?.pid;
    if (child !== undefined && pid !== undefined && failure === undefined) {
      child.once("exit", (exitCode, signal) => {
        recordVmEnd(logs.stderrPath, exitCode, signal);
        onExit?.(pid);
      });
      child.unref();
    }
    result =
      failure !== undefined || pid === undefined
        ? failed(`The VM ${command} did not start${failure ? `: ${failure.message}` : "."}`)
        : {
            ok: true,
            launch: { ...report, pid, logs: { stdout: logs.stdoutPath, stderr: logs.stderrPath } },
          };
  } finally {
    fs.closeSync(stdoutFd);
    if (stderrFd !== undefined) {
      fs.closeSync(stderrFd);
    }
  }
  pruneLaunchLogs(profile.logsDir, imageName, logs);
  sweepLaunchLogs(profile.logsDir, profile.imagesDir);
  return result;
}

/** The grace periods of a start that waits: those of its kill, and how long it reads the output of a VM that ended. */
interface WaitedGrace extends KillGrace {
  outputGraceMs: number;
}

const defaultOutputGraceMs = 2_000;
/** How much of each output a waited start keeps: its end, where the VM says why it stopped. */
const outputKeptChars = 64 * 1024;

// The VM leads a process group of its own, as a detached one does, so that
// a kill reaches what it started; it goes with this process all the same.
function runWaited(
  command: string,
  args: string[],
  cwd: string,
  report: LaunchReport,
  {
    timeoutMs,
    reach,
    outputGraceMs,
    ...grace
  }: { timeoutMs: number; reach: StartImageInput["reach"] } & WaitedGrace,
): Promise<StartImageResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { cwd, windowsHide: true, detached: process.platform !== "win32" });
    } catch (error) {
      resolve(failed(`The VM ${command} did not start: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const pid = child.pid;
    // An exit runs no timer: only a signal sent now reaches the group.
    const killOnExit = () => {
      if (pid !== undefined) {
        killTreeNow(pid);
      }
    };
    process.once("exit", killOnExit);
    const output = { stdout: "", stderr: "" };
    const keep = (stream: "stdout" | "stderr") => (chunk: string) => {
      const text = output[stream] + chunk;
      output[stream] = text.length > outputKeptChars ? text.slice(-outputKeptChars) : text;
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", keep("stdout"));
    child.stderr?.on("data", keep("stderr"));

    let settled = false;
    let exited = false;
    let stopped: { afterMs: number; neverReached?: true } | undefined;
    const timers: NodeJS.Timeout[] = [];
    const later = (ms: number, action: () => void) => timers.push(setTimeout(action, ms));
    // The pipes go with the answer: a process the VM started may hold them.
    const settle = (result: StartImageResult) => {
      if (!settled) {
        settled = true;
        timers.forEach(clearTimeout);
        process.removeListener("exit", killOnExit);
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve(result);
      }
    };
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      const launch = { ...report, output: { ...output } };
      if (stopped !== undefined) {
        const { afterMs, ...why } = stopped;
        settle({ ...failed(`The VM was stopped after ${duration(afterMs)}.`), launch: { ...launch, ...why } });
      } else if (exitCode !== 0) {
        settle({
          ...failed(exitCode === null ? `The VM was stopped by ${signal}.` : `The VM exited with code ${exitCode}.`),
          launch: { ...launch, ...(exitCode === null ? {} : { exitCode }) },
        });
      } else {
        settle({ ok: true, launch });
      }
    };
    // Asked to stop first, then killed, with what it started: a VM may
    // ignore the request, and the answer comes whatever it does. One that
    // ended by itself, whose output is still awaited, was not stopped.
    const stop = (why: NonNullable<typeof stopped>) => {
      if (stopped !== undefined || exited) {
        return;
      }
      stopped = why;
      const ended = pid === undefined ? Promise.resolve() : endTree(pid, grace).catch(() => undefined);
      void ended.then(() => later(outputGraceMs, () => finish(null, "SIGKILL")));
    };
    later(timeoutMs, () => stop({ afterMs: timeoutMs }));
    if (reach !== undefined) {
      later(reach.withinMs, () => {
        if (!fs.existsSync(reach.file)) {
          stop({ afterMs: reach.withinMs, neverReached: true });
        }
      });
    }
    child.on("error", (error) => {
      settle(failed(`The VM ${command} did not start: ${error.message}`));
    });
    // Its output ends once every process holding it ends: a process the VM
    // started may outlive it, so the answer does not wait for that long.
    child.on("exit", (exitCode, signal) => {
      exited = true;
      later(outputGraceMs, () => finish(exitCode, signal));
    });
    child.on("close", finish);
  });
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes >= 1 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${Math.round(ms / 1_000)} s`;
}

function failed(diagnostic: string): StartImageResult {
  return { ok: false, diagnostic };
}
