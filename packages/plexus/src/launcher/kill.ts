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
import { isPidAlive } from "../images/store.js";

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
function isVmPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;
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
 * led runs, and with EINVAL for a pid no VM has. Given `vm`, it goes by it
 * too: its pid may become another process's within the grace.
 */
export async function endTree(pid: number, grace: Partial<KillGrace> = {}, vm?: StartedVm): Promise<void> {
  refuseNonVm(pid);
  const { killGraceMs, groupGraceMs } = { ...defaultKillGrace, ...grace };
  if (process.platform === "win32") {
    return taskkill(pid);
  }
  const runs = () => vm?.runs() !== false && isPidAlive(pid);
  const groupLeft = () => vm?.isLeft() !== false && groupRuns(pid);
  const leads = groupLeft();
  if (runs()) {
    process.kill(pid, "SIGTERM");
    if (!(await gone(runs, killGraceMs))) {
      signalQuietly(pid, "SIGKILL");
      await gone(runs, killedWaitMs);
    }
  } else if (!leads) {
    throw Object.assign(new Error(`kill ESRCH ${pid}`), { code: "ESRCH" });
  }
  if (!leads || !groupLeft()) {
    return;
  }
  signalQuietly(-pid, "SIGTERM");
  if (!(await gone(groupLeft, groupGraceMs))) {
    signalQuietly(-pid, "SIGKILL");
  }
}

/**
 * The VMs this process started, and those that ended and left something they
 * started running. The system gives no other process the pid of one until
 * this process heard that it ended, nor of a group while the group runs: what
 * is killed here is what was started here, whatever took a pid since.
 */
export class StartedVms {
  /** The latest VM started with each pid. */
  private readonly latest = new Map<number, StartedVm>();

  started(pid: number): void {
    // The system gave the pid again: nothing of the VM that had it is left.
    this.latest.get(pid)?.gone();
    this.latest.set(pid, new StartedVm(pid));
  }

  /** The VM ended, as the system just told this process. */
  ended(pid: number): void {
    if (this.latest.get(pid)?.ended() === "gone") {
      this.latest.delete(pid);
    }
  }

  runs(pid: number): boolean {
    return this.latest.get(pid)?.runs() === true;
  }

  /** The VM that has the pid now, and stays that one should a later VM get its pid. */
  vm(pid: number): StartedVm {
    return this.latest.get(pid) ?? new StartedVm(pid, "gone");
  }
}

/** One VM this process started, with what it started: never another process that got its pid since. */
export class StartedVm {
  constructor(
    private readonly pid: number,
    private state: "runs" | "left its group" | "gone" = "runs",
  ) {}

  /** Records that it ended, and answers whether something it started is left. */
  ended(): "left its group" | "gone" {
    return (this.state = process.platform !== "win32" && groupRuns(this.pid) ? "left its group" : "gone");
  }

  gone(): void {
    this.state = "gone";
  }

  /** Whether the VM runs: what it started may outlive it. */
  runs(): boolean {
    return this.state === "runs";
  }

  /** Whether the VM, or what it started, still runs. */
  isLeft(): boolean {
    // Alive again, the pid is another process's: the group had ended.
    if (this.state === "left its group" && (isPidAlive(this.pid) || !groupRuns(this.pid))) {
      this.state = "gone";
    }
    return this.state !== "gone";
  }

  /** Ends what is left as `endTree` does, without a look at the process list. */
  async end(grace: Partial<KillGrace>): Promise<void> {
    if (this.isLeft()) {
      await endTree(this.pid, grace, this);
    }
  }

  /** Kills what is left outright, before it returns. */
  killNow(): void {
    if (this.isLeft()) {
      killTreeNow(this.pid);
    }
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

/** Ends the process tree; a process that is gone rejects with ESRCH, as `process.kill` does. */
function taskkill(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (error, _stdout, stderr) => {
      if (error === null) {
        resolve();
      } else if (!isPidAlive(pid)) {
        reject(Object.assign(new Error(`kill ESRCH ${pid}`), { code: "ESRCH" }));
      } else {
        reject(new Error(String(stderr).trim() || error.message));
      }
    });
  });
}
