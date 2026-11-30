/**
 * The Pharo VMs the images run on, one slot per Pharo version, named as Pharo
 * Launcher names them (`140-x64`) so that a home it filled keeps its VMs. A
 * slot is filled from files.pharo.org, where Pharo Launcher, the zeroconf
 * scripts and smalltalkCI fetch theirs.
 */
import fs from "node:fs";
import path from "node:path";
import { download } from "./download.js";
import type { LauncherImage } from "./models.js";
import { unzip } from "./unzip.js";

/** The VM of a Pharo version for a host (`PhLVmProvider>>urlTemplate`). */
export function vmUrl(
  pharoVersion: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  const os = { darwin: "Darwin", linux: "Linux", win32: "Windows" }[platform as string];
  const cpu =
    arch === "x64" ? "x86_64" : arch === "arm64" ? (platform === "linux" ? "aarch64" : "arm64") : undefined;
  return os === undefined || cpu === undefined
    ? undefined
    : `https://files.pharo.org/get-files/${pharoVersion}/pharo-vm-${os}-${cpu}-stable.zip`;
}

/**
 * The slot of the VM an image needs, `<version>-x64`: the one its last launch
 * by Pharo Launcher used, else its Pharo version, else what its template's
 * URL or name says. Undefined for an image whose version nothing tells, and
 * for a 32-bit one, which no VM of files.pharo.org's current layout runs.
 */
export function imageVmId(image: LauncherImage): string | undefined {
  if (image.vmId) {
    return image.vmId;
  }
  if (image.architecture === "32") {
    return undefined;
  }
  const version = image.pharoVersion?.replace(/^(\d+)\.(\d+)$/, "$1$2") ?? versionFromTemplate(image);
  return version === undefined ? undefined : `${version}-x64`;
}

/** The Pharo version of a slot: `140` for `140-x64`. */
export function slotVersion(vmId: string): string | undefined {
  return /^(\d{2,3})-/.exec(vmId)?.[1];
}

function versionFromTemplate(image: LauncherImage): string | undefined {
  const fromUrl = image.template?.url?.match(/(?:^|[/-])(\d{2,3})(?:[./-]|$)/)?.[1];
  if (fromUrl) {
    return normalizedVersion(fromUrl);
  }
  const fromName = image.template?.name?.match(/\b(?:Pharo|Moose)\D*(\d{2,3}(?:\.\d+)?)/i)?.[1];
  return fromName ? normalizedVersion(fromName) : undefined;
}

// "14" and "14.0" are 140, as "140" is.
function normalizedVersion(value: string): string {
  const numeric = /^(\d{2,3})(?:\.(\d+))?$/.exec(value.trim());
  if (!numeric) {
    return value.trim();
  }
  const major = numeric[1];
  const minor = numeric[2] ?? (major.length === 2 ? "0" : "");
  return `${major}${minor}`;
}

/** The executable of a filled slot, if it holds one. */
export function vmExecutable(vmDirectory: string): string | undefined {
  const known = [
    path.join(vmDirectory, "Pharo.app", "Contents", "MacOS", "Pharo"),
    path.join(vmDirectory, "Pharo.exe"),
    path.join(vmDirectory, "PharoConsole.exe"),
    path.join(vmDirectory, "pharo"),
    path.join(vmDirectory, "pharo-vm", "pharo"),
  ].find((candidate) => isFile(candidate));
  return known ?? scanForExecutable(vmDirectory);
}

/**
 * The VM of slot `vmId` in `vmsDir`, installed first when the slot is empty,
 * by way of `staging`, a directory that does not exist yet, on the same file
 * system, removed either way. Throws why it could not be.
 */
export async function ensureVm(
  vmsDir: string,
  vmId: string,
  staging: string,
): Promise<{ vmPath: string; vmDirectory: string; installed: boolean }> {
  const vmDirectory = path.join(vmsDir, vmId);
  const present = vmExecutable(vmDirectory);
  if (present !== undefined) {
    return { vmPath: present, vmDirectory, installed: false };
  }

  const version = slotVersion(vmId);
  const url = version === undefined ? undefined : vmUrl(version);
  if (url === undefined) {
    throw new Error(
      version === undefined
        ? `Cannot tell which Pharo version VM ${vmId} is for.`
        : `files.pharo.org has no VM for ${process.platform} on ${process.arch}.`,
    );
  }

  const archive = path.join(staging, "vm.zip");
  const unpacked = path.join(staging, "unpacked");
  try {
    fs.mkdirSync(vmsDir, { recursive: true });
    await download(url, archive);
    await unzip(archive, unpacked);
    if (vmExecutable(unpacked) === undefined) {
      throw new Error(`${url} holds no Pharo executable.`);
    }
    // A slot without a VM is replaced; one another start filled meanwhile is kept.
    if (vmExecutable(vmDirectory) === undefined) {
      fs.rmSync(vmDirectory, { recursive: true, force: true });
    }
    try {
      fs.renameSync(unpacked, vmDirectory);
    } catch (error) {
      if (vmExecutable(vmDirectory) === undefined) {
        throw error;
      }
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }

  const vmPath = vmExecutable(vmDirectory);
  if (vmPath === undefined) {
    throw new Error(`VM ${vmId} was installed into ${vmDirectory}, but no Pharo executable is in it.`);
  }
  return { vmPath, vmDirectory, installed: true };
}

function scanForExecutable(vmDirectory: string): string | undefined {
  const stack = [vmDirectory];
  let visited = 0;
  while (stack.length > 0 && visited < 5_000) {
    const current = stack.pop()!;
    visited += 1;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
      } else if (entry.isFile() && /^(?:Pharo|PharoConsole|pharo)(?:\.exe)?$/i.test(entry.name)) {
        return entryPath;
      }
    }
  }
  return undefined;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
