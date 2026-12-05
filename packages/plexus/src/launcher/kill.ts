/**
 * Ending a VM with the processes it started. A VM PLexus starts is spawned
 * detached, so it leads a process group of its own, which the processes it
 * starts join: a signal to the group reaches them all. The VM goes first,
 * and the rest of its group once it is gone, which is when a daemon it
 * started, such as one serving a mount, cleans up on its own: asked to stop
 * then, it unmounts rather than leave the mount behind. On Windows, which has
 * no signals, taskkill ends the process tree outright.
 */
import { execFile } from "node:child_process";

/** How long a kill waits for a VM, then for what it started, to end once asked. */
export interface KillGrace {
  /** How long a VM asked to stop has before it is killed outright. */
  killGraceMs: number;
  /**
   * How long the processes a VM started have, once it is gone and they are
   * asked to stop, before they are killed outright: long enough for a daemon
   * to unmount what it mounted.
   */
  groupGraceMs: number;
}

export const defaultKillGrace: KillGrace = { killGraceMs: 5_000, groupGraceMs: 10_000 };

/** How often a kill looks whether what it asked to stop has gone. */
const killPollMs = 50;

/** How long a kill waits for a process killed outright to be gone. */
const killedWaitMs = 1_000;

/**
 * Whether `pid` can name a VM: a positive integer that is neither init's nor
 * one `process.kill` would read as a group, as 0 names this process's and -1
 * every process the user owns.
 */
export function isVmPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;
}

/**
 * Sends `signal` to the process and what it started: to the process group it
 * leads, or to the process alone when it leads none, as a VM another program
 * started may not. On Windows, ends the tree whatever the signal. Rejects as
 * `process.kill` does, with ESRCH for a process that is gone, and with
 * EINVAL for a pid no VM has.
 */
export async function signalTree(pid: number, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
  refuseNonVm(pid);
  if (process.platform === "win32") {
    return taskkill(pid);
  }
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
    process.kill(pid, signal);
  }
}

/**
 * Kills the process and its group outright, at once and synchronously, for
 * when there is no time to ask: as this process exits. Does nothing for a
 * process that is gone or a pid no VM has.
 */
export function killTreeNow(pid: number): void {
  if (!isVmPid(pid)) {
    return;
  }
  for (const target of process.platform === "win32" ? [pid] : [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // Gone already, or no group of its own.
    }
  }
}

/**
 * Asks the process to stop and kills it outright once `killGraceMs` has
 * passed, then, once it is gone, does the same with what it started, given
 * `groupGraceMs`. Rejects with ESRCH when neither the process nor a group it
 * led runs, and with EINVAL for a pid no VM has.
 */
export async function endTree(pid: number, grace: Partial<KillGrace> = {}): Promise<void> {
  refuseNonVm(pid);
  const { killGraceMs, groupGraceMs } = { ...defaultKillGrace, ...grace };
  if (process.platform === "win32") {
    return taskkill(pid);
  }
  const leads = groupRuns(pid);
  if (runs(pid)) {
    process.kill(pid, "SIGTERM");
    if (!(await gone(() => runs(pid), killGraceMs))) {
      signalQuietly(pid, "SIGKILL");
      await gone(() => runs(pid), killedWaitMs);
    }
  } else if (!leads) {
    throw Object.assign(new Error(`kill ESRCH ${pid}`), { code: "ESRCH" });
  }
  if (!leads || !groupRuns(pid)) {
    return;
  }
  signalQuietly(-pid, "SIGTERM");
  if (!(await gone(() => groupRuns(pid), groupGraceMs))) {
    signalQuietly(-pid, "SIGKILL");
  }
}

function refuseNonVm(pid: number): void {
  if (!isVmPid(pid)) {
    throw Object.assign(new Error(`${String(pid)} is not the pid of a VM.`), { code: "EINVAL" });
  }
}

/** Whether `stillRuns` turned false within `withinMs`, looking every `killPollMs`. */
async function gone(stillRuns: () => boolean, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (stillRuns()) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(killPollMs, Math.max(1, deadline - Date.now()))));
  }
  return true;
}

function signalQuietly(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal);
  } catch {
    // Gone meanwhile.
  }
}

/** Whether a process group the process leads, or led, runs. */
function groupRuns(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Ends the process tree; a process that is gone rejects with ESRCH, as `process.kill` does. */
function taskkill(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (error, _stdout, stderr) => {
      if (error === null) {
        resolve();
      } else if (!runs(pid)) {
        reject(Object.assign(new Error(`kill ESRCH ${pid}`), { code: "ESRCH" }));
      } else {
        reject(new Error(String(stderr).trim() || error.message));
      }
    });
  });
}
