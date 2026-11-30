/**
 * The machine's processes that may be Pharo VMs: those whose command line
 * names a `.image` and whose program is Pharo's or Squeak's. Which image of
 * the store each one runs is `processesOfImages`'s to tell.
 */
import { spawn } from "node:child_process";

export interface NativeProcess {
  pid: number;
  commandLine: string;
}

export type NativeProcessCommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<string>;

export interface NativeProcessOptions {
  platform?: NodeJS.Platform;
  runCommand?: NativeProcessCommandRunner;
}

const listingTimeoutMs = 30_000;

/**
 * The machine's Pharo processes. Throws why they cannot be listed.
 */
export async function listNativeProcesses(options: NativeProcessOptions = {}): Promise<NativeProcess[]> {
  const platform = options.platform ?? process.platform;
  const runCommand = options.runCommand ?? runProcessCommand;
  if (platform === "win32") {
    return parseWindowsProcessJson(await runCommand("powershell.exe", windowsQuery, listingTimeoutMs));
  }
  if (platform === "darwin" || platform === "linux") {
    return parsePosixProcessTable(await runCommand("ps", ["-axo", "pid=,args="], listingTimeoutMs));
  }
  throw new Error(`listing processes is not supported on ${platform}`);
}

/** The Pharo processes of `ps -axo pid=,args=`. */
export function parsePosixProcessTable(source: string): NativeProcess[] {
  return source.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
    const pid = Number(match?.[1]);
    return match && pid > 0 && /\.image/i.test(match[2]) && /pharo|squeak/i.test(match[2])
      ? [{ pid, commandLine: match[2] }]
      : [];
  });
}

// Windows PowerShell writes in the console's code page unless told.
const windowsQuery = [
  "-NoProfile",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
  [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
    "Get-CimInstance Win32_Process |",
    "Where-Object { $_.CommandLine -and $_.CommandLine -match '\\.image' -and ($_.Name -match 'Pharo|Squeak') } |",
    "Select-Object ProcessId, CommandLine |",
    "ConvertTo-Json -Compress",
  ].join(" "),
];

function parseWindowsProcessJson(source: string): NativeProcess[] {
  const trimmed = source.trim();
  const parsed = trimmed
    ? (JSON.parse(trimmed) as WindowsProcessRecord | WindowsProcessRecord[] | null)
    : null;
  const records = parsed === null ? [] : Array.isArray(parsed) ? parsed : [parsed];
  return records.flatMap((record) =>
    record.ProcessId && record.CommandLine ? [{ pid: record.ProcessId, commandLine: record.CommandLine }] : [],
  );
}

interface WindowsProcessRecord {
  ProcessId?: number;
  CommandLine?: string;
}

function runProcessCommand(command: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // Under the C locale ps writes a non-ASCII byte as `M-CM-)`, and no image
    // path matches a command line spelled so.
    const child = spawn(command, [...args], {
      windowsHide: true,
      env: { ...process.env, LC_ALL: "C.UTF-8" },
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`${command} did not list the processes within ${timeoutMs / 1000} s`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timeout);
      if (exitCode === 0) {
        resolve(stdout);
      } else {
        reject(new Error(stderr.trim() || `${command} exited with ${exitCode}`));
      }
    });
  });
}
