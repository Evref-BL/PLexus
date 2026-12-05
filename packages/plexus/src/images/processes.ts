/**
 * A running image is a process whose command line names its image file. The
 * host's process list, asked once per call, is the only source.
 */
import fs from "node:fs";
import path from "node:path";
import { PlexusError } from "../errors.js";
import type { KillGrace } from "../launcher/kill.js";
import {
  failureMessage,
  type LauncherProcess,
} from "../launcher/port.js";
import type { Display } from "../types.js";
import type { ImagesContext } from "./context.js";
import { isPidAlive } from "./store.js";

export async function hostProcesses(context: ImagesContext): Promise<LauncherProcess[]> {
  const result = await context.launcher().listProcesses();
  if (!result.ok) {
    throw new PlexusError(
      "launcher-failed",
      failureMessage(result),
    );
  }
  return result.data?.processes ?? [];
}

/**
 * The VMs running this image file. Matched on the real path, never on a
 * basename or a substring, which would take `shop-mcp-eval` for `mcp-eval`.
 */
export function vmsOn(
  imagePath: string,
  processes: readonly LauncherProcess[],
): LauncherProcess[] {
  const image = realPath(imagePath);
  return processes.filter((process) => {
    const candidate = imagePathOf(process);
    return candidate !== undefined && samePath(realPath(candidate), image);
  });
}

export function displayOf(process: LauncherProcess): Display {
  return /(^|\s|")--headless(\s|"|$)/.test(process.commandLine)
    ? "headless"
    : "interactive";
}

export interface KillFailure {
  pid: number;
  reason: string;
}

/**
 * Kill each VM, all at once, since a kill may wait for a VM that ignores the
 * request to stop, and say which kills failed and why. A kill that fails on a
 * VM that is gone meanwhile did what it was asked.
 */
export async function killVms(
  context: ImagesContext,
  pids: readonly number[],
  grace?: Partial<KillGrace>,
): Promise<KillFailure[]> {
  const launcher = context.launcher();
  const reasons = await Promise.all(
    pids.map(async (pid) => {
      try {
        const result = await launcher.killProcess(grace === undefined ? { pid } : { pid, grace });
        return result.ok ? undefined : failureMessage(result);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }),
  );
  return pids.flatMap((pid, index) => {
    const reason = reasons[index];
    return reason !== undefined && isPidAlive(pid) ? [{ pid, reason }] : [];
  });
}

export function killFailureLines(failures: readonly KillFailure[]): string[] {
  return failures.map(({ pid, reason }) => `Killing pid ${pid} failed: ${reason}`);
}

// A relative path names a file only from the VM's working directory, which
// the process list does not say.
function imagePathOf(process: LauncherProcess): string | undefined {
  return path.isAbsolute(process.imagePath) ? process.imagePath : undefined;
}

function realPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}
