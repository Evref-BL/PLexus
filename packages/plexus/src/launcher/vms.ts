/**
 * The Pharo VMs the images run on, one slot per Pharo version, named as Pharo
 * Launcher names them (`140-x64`) so that a home it filled keeps its VMs. A
 * slot is filled from files.pharo.org, where Pharo Launcher, the zeroconf
 * scripts and smalltalkCI fetch theirs.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { download, DownloadError } from "./download.js";
import { removeQuietly, renameRetrying } from "./files.js";
import type { ImageRecord } from "./models.js";
import { unzip } from "./unzip.js";

/**
 * Pharo 9's VM on Windows: PharoVM 9.0.22. The stable VM files.pharo.org gives
 * Pharo 9 there, PharoVM 10.3.4, crashes with an access violation when a
 * Pharo 9 image adds a method to a class that uses a trait, such as a Spec
 * presenter: loading code into Spec. So did every 10.0 to 10.3 VM tried, and
 * 12.0.8; 9.0.11 and 9.0.22 did not. It has a slot of its own, so that a
 * `90-x64` slot filled with the stable VM is not used.
 */
const pharo9WindowsVm = {
  url: "https://files.pharo.org/vm/pharo-spur64-headless/Windows-x86_64/PharoVM-9.0.22-421845e1-Windows-x86_64-bin.zip",
  slot: "90-x64-9.0.22",
};

/** The VM of a Pharo version for a host (`PhLVmProvider>>urlTemplate`), but Pharo 9's on Windows. */
export function vmUrl(
  pharoVersion: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = hostArch(),
): string | undefined {
  const os = { darwin: "Darwin", linux: "Linux", win32: "Windows" }[platform as string];
  const cpu =
    arch === "x64" ? "x86_64" : arch === "arm64" ? (platform === "linux" ? "aarch64" : "arm64") : undefined;
  if (os === undefined || cpu === undefined) {
    return undefined;
  }
  return pharoVersion === "90" && os === "Windows" && cpu === "x86_64"
    ? pharo9WindowsVm.url
    : `https://files.pharo.org/get-files/${pharoVersion}/pharo-vm-${os}-${cpu}-stable.zip`;
}

// A slot's name, as Pharo Launcher names them: `140-x64`. Anything else an
// image's metadata says is not taken as a directory name.
const slotName = /^\d{2,3}-[A-Za-z0-9_]+$/;

// The processor, not Node's: an x64 Node on Apple silicon runs translated,
// and a VM for arm64 runs there without (`MacOSXPlatform>>hostArchitecture`).
function hostArch(): string {
  if (process.platform === "darwin" && process.arch === "x64") {
    try {
      if (execFileSync("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"], { encoding: "utf8" }).trim() === "1") {
        return "arm64";
      }
    } catch {
      // No such key: an Intel Mac.
    }
  }
  return process.arch;
}

/**
 * The slot of the VM an image needs, `<version>-x64`: the one its last launch
 * by Pharo Launcher used, else its Pharo version, else what its template's
 * URL or name says. Undefined for an image whose version nothing tells, and
 * for a 32-bit one, which no VM of files.pharo.org's current layout runs.
 */
export function imageVmId(image: ImageRecord): string | undefined {
  if (image.architecture === "32") {
    return undefined;
  }
  if (image.vmId && slotName.test(image.vmId)) {
    return image.vmId;
  }
  const version =
    image.pharoVersion?.replace(/^(\d+)\.(\d+)$/, "$1$2") ?? (image.template && versionFromTemplate(image.template));
  return version === undefined ? undefined : `${version}-x64`;
}

/** The Pharo version of a slot: `140` for `140-x64`. */
export function slotVersion(vmId: string): string | undefined {
  return /^(\d{2,3})-/.exec(vmId)?.[1];
}

/** The Pharo version a template's URL, else its name, says: `140`. */
export function versionFromTemplate(template: { name: string; url?: string }): string | undefined {
  // Moose's archives name the version of their Pharo last: `Moose8-old-stable-Pharo64-8.0.zip`.
  const ofMoose = /-Pharo64-(\d{1,2})(?:\.(\d))?\.zip$/i.exec(template.url ?? "");
  if (ofMoose !== null) {
    return `${ofMoose[1]}${ofMoose[2] ?? "0"}`;
  }
  const fromUrl = template.url?.match(/(?:^|[/-])(\d{2,3})(?:[./-]|$)/)?.[1];
  const fromName = template.name.match(/\b(?:Pharo|Moose)\D*(\d{2,3}(?:\.\d+)?)/i)?.[1];
  const numeric = /^(\d{2,3})(?:\.(\d+))?$/.exec(fromUrl ?? fromName ?? "");
  if (!numeric) {
    return undefined;
  }
  // "14" and "14.0" are 140, as "140" is.
  const [, major, minor] = numeric;
  return `${major}${minor ?? (major.length === 2 ? "0" : "")}`;
}

/** The executable of a filled slot, if it holds one. */
export function vmExecutable(vmDirectory: string): string | undefined {
  const known = [
    path.join(vmDirectory, "Pharo.app", "Contents", "MacOS", "Pharo"),
    path.join(vmDirectory, "Pharo.exe"),
    path.join(vmDirectory, "PharoConsole.exe"),
    path.join(vmDirectory, "pharo"),
    path.join(vmDirectory, "pharo-vm", "pharo"),
  ].find((candidate) => isRunnable(candidate));
  return known ?? scanForExecutable(vmDirectory);
}

/**
 * Whether a VM knows an option, which its library then names. A VM does not
 * start on one it does not know, and a slot may hold an old one.
 */
export function vmKnows(vmPath: string, option: string): boolean {
  const beside = path.dirname(vmPath);
  for (const library of ["PharoVMCore.dll", "lib/libPharoVMCore.so", "../lib/libPharoVMCore.so", "Plugins/libPharoVMCore.dylib"]) {
    try {
      return fs.readFileSync(path.join(beside, library)).includes(option);
    } catch {
      // Not laid out so.
    }
  }
  return false;
}

/** The directory of slot `vmId` whose VM comes from `url`: the slot's name, but Pharo 9's on Windows. */
export function slotDirectory(vmId: string, url: string | undefined): string {
  return url === pharo9WindowsVm.url ? pharo9WindowsVm.slot : vmId;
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
  timeoutMs?: number,
): Promise<{ vmPath: string; vmDirectory: string; installed: boolean }> {
  const version = slotName.test(vmId) ? slotVersion(vmId) : undefined;
  if (version === undefined) {
    throw new Error(`${vmId} names no VM slot.`);
  }
  const url = vmUrl(version);
  const vmDirectory = path.join(vmsDir, slotDirectory(vmId, url));
  const present = vmExecutable(vmDirectory);
  if (present !== undefined) {
    return { vmPath: present, vmDirectory, installed: false };
  }

  const pharo = `Pharo ${version.slice(0, -1)}.${version.slice(-1)}`;
  if (Number(version) < 90) {
    // files.pharo.org keeps earlier VMs in another layout, for images no MCP runs in.
    throw new Error(`PLexus runs no image older than Pharo 9.0, and this one is ${pharo}.`);
  }
  if (url === undefined) {
    throw new Error(`files.pharo.org has no VM for ${process.platform} on ${hostArch()}.`);
  }
  const archive = path.join(staging, "vm.zip");
  const unpacked = path.join(staging, "unpacked");
  try {
    try {
      await download(url, archive, timeoutMs);
    } catch (error) {
      throw error instanceof DownloadError && error.status === 404
        ? new Error(`files.pharo.org has no VM of ${pharo} for ${process.platform} on ${hostArch()}: ${url} is not there.`)
        : error;
    }
    await unzip(archive, unpacked, url);
    if (vmExecutable(unpacked) === undefined) {
      throw new Error(`${url} holds no Pharo executable.`);
    }
    await fillSlot(unpacked, vmDirectory, path.join(staging, "replaced"));
  } finally {
    await removeQuietly(staging);
  }

  const vmPath = vmExecutable(vmDirectory);
  if (vmPath === undefined) {
    throw new Error(`VM ${vmId} was installed into ${vmDirectory}, but no Pharo executable is in it.`);
  }
  return { vmPath, vmDirectory, installed: true };
}

/**
 * Renames the VM into its slot, whole. A slot without a VM, what a removed
 * VM left, is moved aside first; one another start filled meanwhile is kept.
 */
async function fillSlot(unpacked: string, vmDirectory: string, aside: string): Promise<void> {
  fs.mkdirSync(path.dirname(vmDirectory), { recursive: true });
  if (fs.existsSync(vmDirectory) && vmExecutable(vmDirectory) === undefined) {
    try {
      fs.renameSync(vmDirectory, aside);
    } catch {
      // Moved or filled by another start: the rename below says which.
    }
  }
  try {
    await renameRetrying(unpacked, vmDirectory);
  } catch (error) {
    if (vmExecutable(vmDirectory) === undefined) {
      throw error;
    }
  }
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
      } else if (/^(?:Pharo|PharoConsole|pharo)(?:\.exe)?$/i.test(entry.name) && isRunnable(entryPath)) {
        return entryPath;
      }
    }
  }
  return undefined;
}

// A file the system can run: on Unix, one whose mode lets it.
function isRunnable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) {
      return false;
    }
    if (process.platform !== "win32") {
      fs.accessSync(file, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}
