/**
 * Ending a VM with the processes it started. A VM PLexus starts is spawned
 * detached, so it leads a process group of its own, which the processes it
 * starts join: a signal to the group reaches them all. On Windows, which has
 * no signals, taskkill ends the process tree outright.
 */
import { execFile } from "node:child_process";

/** How long a VM asked to stop has before it is killed outright. */
export const defaultKillGraceMs = 5_000;

/** How often a kill looks whether what it asked to stop has gone. */
const killPollMs = 50;

/**
 * Sends `signal` to the process and what it started: to the process group it
 * leads, or to the process alone when it leads none, as a VM another program
 * started may not. On Windows, ends the tree whatever the signal. Rejects as
 * `process.kill` does, with ESRCH for a process that is gone.
 */
export async function signalTree(pid: number, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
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
 * Asks the process and what it started to stop, and kills them outright once
 * `graceMs` has passed while any of them runs. Rejects as `signalTree` does
 * when the first request fails, with ESRCH for a process that is gone.
 */
export async function endTree(pid: number, graceMs: number = defaultKillGraceMs): Promise<void> {
  await signalTree(pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (treeRuns(pid)) {
    if (Date.now() >= deadline) {
      await signalTree(pid, "SIGKILL").catch(() => undefined);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(killPollMs, Math.max(1, deadline - Date.now()))));
  }
}

/** Whether any process of the group the process leads runs, or the process itself when it leads none. */
function treeRuns(pid: number): boolean {
  if (process.platform === "win32") {
    return runs(pid);
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM" || (code === "ESRCH" && runs(pid));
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
