import { spawn } from "node:child_process";
import path from "node:path";
import {
  afterLeadingDigits,
  hasCaseInsensitiveSuffix,
  leadingDigits,
  quotedValues,
  whitespaceTokens,
} from "./textTokens.js";

interface WindowsProcessRecord {
  ProcessId?: number;
  ExecutablePath?: string;
  CommandLine?: string;
}

/**
 * A Pharo process of the machine, as its command line shows it: the image it
 * names, when it names one, read from that line alone.
 */
export interface NativeProcess {
  pid: number;
  commandLine: string;
  executablePath?: string;
  imagePath?: string;
  imageName?: string;
}

type PharoProcessRecord = NativeProcess;

export type NativeProcessCommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<string>;

export interface NativeProcessOptions {
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  runCommand?: NativeProcessCommandRunner;
}

function basenameWithoutImageExtension(imagePath: string): string {
  return path.basename(imagePath).replace(/\.image$/i, "");
}

function mentionsPharoRuntime(commandLine: string): boolean {
  const lower = commandLine.toLowerCase();
  return lower.includes("pharo") || lower.includes("squeak");
}

function imagePathFromCommandLine(commandLine: string): string | undefined {
  const quoted = quotedValues(commandLine).find((value) =>
    hasCaseInsensitiveSuffix(value, ".image"),
  );
  return (
    quoted ??
    whitespaceTokens(commandLine).find((value) =>
      hasCaseInsensitiveSuffix(value, ".image"),
    )
  );
}

function runProcessCommand(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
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
      reject(
        new Error(`${command} process query timed out after ${timeoutMs}ms`),
      );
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

function parseWindowsProcessJson(source: string): WindowsProcessRecord[] {
  const trimmed = source.trim();
  if (!trimmed) {
    return [];
  }

  const parsed = JSON.parse(trimmed) as
    | WindowsProcessRecord
    | WindowsProcessRecord[]
    | null;
  if (!parsed) {
    return [];
  }

  return Array.isArray(parsed) ? parsed : [parsed];
}

async function listWindowsPharoProcesses(
  timeoutMs: number,
  runCommand: NativeProcessCommandRunner,
): Promise<PharoProcessRecord[]> {
  // Windows PowerShell writes in the console's code page unless told.
  const script = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
    "$processes = Get-CimInstance Win32_Process |",
    "Where-Object { $_.CommandLine -and $_.CommandLine -match '\\.image' -and ($_.Name -match 'Pharo|Squeak') } |",
    "Select-Object ProcessId, ExecutablePath, CommandLine;",
    "$processes | ConvertTo-Json -Compress",
  ].join(" ");
  const json = await runCommand(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
    timeoutMs,
  );

  return parseWindowsProcessJson(json)
    .map((record) => {
      const commandLine = record.CommandLine ?? "";
      const imagePath = imagePathFromCommandLine(commandLine);
      const pid = record.ProcessId;

      if (!pid || !commandLine) {
        return undefined;
      }

      return {
        pid,
        commandLine,
        ...(record.ExecutablePath
          ? { executablePath: record.ExecutablePath }
          : {}),
        ...(imagePath
          ? {
              imagePath,
              imageName: basenameWithoutImageExtension(imagePath),
            }
          : {}),
      };
    })
    .filter((process): process is PharoProcessRecord => Boolean(process));
}

function executablePathFromCommandLine(commandLine: string): string | undefined {
  const quoted = commandLine.match(/^"([^"]+)"/)?.[1];

  return quoted ?? commandLine.match(/^(\S+)/)?.[1];
}

export function parsePosixProcessTable(source: string): PharoProcessRecord[] {
  return source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line): PharoProcessRecord | undefined => {
      const pidText = leadingDigits(line);
      const commandLine = afterLeadingDigits(line);
      if (!pidText || !commandLine) {
        return undefined;
      }

      const pid = Number(pidText);
      const imagePath = imagePathFromCommandLine(commandLine);
      if (!pid || !imagePath || !mentionsPharoRuntime(commandLine)) {
        return undefined;
      }
      const executablePath = executablePathFromCommandLine(commandLine);

      return {
        pid,
        commandLine,
        ...(executablePath ? { executablePath } : {}),
        imagePath,
        imageName: basenameWithoutImageExtension(imagePath),
      };
    })
    .filter((process): process is PharoProcessRecord => Boolean(process));
}

async function listPosixPharoProcesses(
  timeoutMs: number,
  runCommand: NativeProcessCommandRunner,
): Promise<PharoProcessRecord[]> {
  const stdout = await runCommand("ps", ["-axo", "pid=,args="], timeoutMs);

  return parsePosixProcessTable(stdout);
}

/**
 * The machine's Pharo processes: each line of the native list that names a
 * `.image` and mentions pharo or squeak. Throws why it cannot list them.
 */
export async function listNativeProcesses(
  options: NativeProcessOptions = {},
): Promise<NativeProcess[]> {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const runCommand = options.runCommand ?? runProcessCommand;
  if (platform === "win32") {
    return listWindowsPharoProcesses(timeoutMs, runCommand);
  }
  if (platform === "darwin" || platform === "linux") {
    return listPosixPharoProcesses(timeoutMs, runCommand);
  }
  throw new Error(`listing processes is not supported on ${platform}`);
}
