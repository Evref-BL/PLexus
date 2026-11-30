/**
 * Starting an image: its VM, installed first when its slot is empty, run on
 * the image file, with the script given. A detached start writes the VM's
 * output to log files and answers at once; one that waits answers what the VM
 * wrote, once it ended.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { findByName, readLauncherImage, scanImages } from "./imageStore.js";
import { launchLogPaths, pruneLaunchLogs, sweepLaunchLogs } from "./launchLogs.js";
import type { LaunchReport, StartImageInput, StartImageResult } from "./models.js";
import type { Profile } from "./profile.js";
import { ensureVm, imageVmId } from "./vms.js";

export async function startImage(
  profile: Profile,
  input: StartImageInput,
  options: { staging: () => string; timeoutMs: number },
): Promise<StartImageResult> {
  const startTime = Date.now();
  const entry = findByName(scanImages(profile.imagesDir).images, input.image);
  if (entry === undefined) {
    return failed(`There is no image ${input.image} in ${profile.imagesDir}.`);
  }
  const image = readLauncherImage(entry);
  const vmId = imageVmId(image);
  if (vmId === undefined) {
    return failed(
      image.architecture === "32"
        ? `${image.name} is a 32-bit image, which PLexus does not run.`
        : `Cannot tell which VM ${image.name} needs: neither its pharo.version, its meta-inf.ston nor its template gives a Pharo version.`,
    );
  }

  let vm: Awaited<ReturnType<typeof ensureVm>>;
  try {
    vm = await ensureVm(profile.vmsDir, vmId, options.staging());
  } catch (error) {
    return failed(`Could not install VM ${vmId}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const report: LaunchReport = {
    imagePath: entry.imagePath,
    displayMode: input.displayMode,
    vmPath: vm.vmPath,
    vmId,
    vmDirectory: vm.vmDirectory,
    vmUpdated: vm.installed,
  };
  const args = [
    ...(input.displayMode === "headless" ? ["--headless"] : []),
    entry.imagePath,
    ...(input.script ? ["eval", input.script] : []),
  ];
  const cwd = path.dirname(entry.imagePath);
  return input.detached
    ? runDetached(profile, entry.name, startTime, vm.vmPath, args, cwd, report)
    : runWaited(vm.vmPath, args, cwd, report, options.timeoutMs);
}

// A detached child outlives this call and its error event arrives after the
// answer, so the one moment a launch can be told from a failure to launch is
// right after spawn: no pid means nothing runs.
function runDetached(
  profile: Profile,
  imageName: string,
  startTime: number,
  command: string,
  args: string[],
  cwd: string,
  report: LaunchReport,
): StartImageResult {
  const logs = launchLogPaths(profile.logsDir, imageName, startTime);
  fs.mkdirSync(profile.logsDir, { recursive: true });
  const stdoutFd = fs.openSync(logs.stdoutPath, "a");
  let stderrFd: number | undefined;
  let result: StartImageResult;
  try {
    stderrFd = fs.openSync(logs.stderrPath, "a");
    const child = spawn(command, args, {
      cwd,
      detached: true,
      stdio: ["ignore", stdoutFd, stderrFd],
      windowsHide: true,
    });
    child.on("error", () => {
      // Reported by the missing pid below, or by the start's wait.
    });
    child.unref();
    result =
      child.pid === undefined
        ? failed(`The VM ${command} did not start.`)
        : {
            ok: true,
            launch: { ...report, pid: child.pid, logs: { stdout: logs.stdoutPath, stderr: logs.stderrPath } },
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

/** How long a waited start reads the output of a VM that ended. */
const outputGraceMs = 2_000;

function runWaited(
  command: string,
  args: string[],
  cwd: string,
  report: LaunchReport,
  timeoutMs: number,
): Promise<StartImageResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { cwd, windowsHide: true });
    } catch (error) {
      resolve(failed(`The VM ${command} did not start: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    let settled = false;
    let afterExit: NodeJS.Timeout | undefined;
    const settle = (result: StartImageResult) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        clearTimeout(afterExit);
        resolve(result);
      }
    };
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      const launch = { ...report, output: { stdout, stderr } };
      if (timedOut) {
        settle({ ...failed(`The VM was stopped after ${duration(timeoutMs)}.`), launch });
      } else if (exitCode !== 0) {
        settle({
          ...failed(exitCode === null ? `The VM was stopped by ${signal}.` : `The VM exited with code ${exitCode}.`),
          launch,
        });
      } else {
        settle({ ok: true, launch });
      }
    };
    child.on("error", (error) => {
      settle(failed(`The VM ${command} did not start: ${error.message}`));
    });
    // Its output ends once every process holding it ends: a process the VM
    // started may outlive it, so the answer does not wait for that long.
    child.on("exit", (exitCode, signal) => {
      afterExit = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(exitCode, signal);
      }, outputGraceMs);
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
