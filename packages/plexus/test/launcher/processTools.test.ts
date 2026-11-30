import { describe, expect, it } from "vitest";
import {
  listNativeProcesses,
  parsePosixProcessTable,
  type NativeProcessCommandRunner,
} from "../../src/launcher/processTools.js";

const mcp13 = "/opt/pharo/pharo --headless /home/ada/images/MCP13/MCP13.image";

/** A command runner that answers `output` and remembers what it was asked. */
function recordingRunner(output: string): {
  runCommand: NativeProcessCommandRunner;
  calls: Array<{ command: string; args: readonly string[] }>;
} {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  return {
    calls,
    runCommand: async (command, args) => {
      calls.push({ command, args });
      return output;
    },
  };
}

describe("the ps process table", () => {
  it("gives the Pharo VMs it lists, with the image each names", () => {
    expect(
      parsePosixProcessTable(`
        100 /usr/bin/node server.js
        3093 ${mcp13}
      `),
    ).toEqual([
      {
        pid: 3093,
        executablePath: "/opt/pharo/pharo",
        imagePath: "/home/ada/images/MCP13/MCP13.image",
        imageName: "MCP13",
        commandLine: mcp13,
      },
    ]);
  });

  it("leaves out a process that names no image, or that is no Pharo VM", () => {
    expect(
      parsePosixProcessTable(
        [
          "200 /opt/pharo/pharo --version",
          "201 /usr/bin/vim /home/ada/notes.image",
          "no pid /opt/pharo/pharo /home/ada/images/MCP13/MCP13.image",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("reads a quoted VM and image whole, spaces included", () => {
    const [vm] = parsePosixProcessTable('4000 "/opt/my pharo/pharo" "/home/ada/images/MCP debug/MCP debug.image"');

    expect(vm).toMatchObject({
      pid: 4000,
      executablePath: "/opt/my pharo/pharo",
      imagePath: "/home/ada/images/MCP debug/MCP debug.image",
      imageName: "MCP debug",
    });
  });
});

describe("listing the machine's Pharo processes", () => {
  it("asks ps on macOS and Linux, and hands over the records it lists", async () => {
    for (const platform of ["darwin", "linux"] as const) {
      const { runCommand, calls } = recordingRunner(`3093 ${mcp13}`);

      const processes = await listNativeProcesses({ platform, runCommand });

      expect(calls).toEqual([{ command: "ps", args: ["-axo", "pid=,args="] }]);
      expect(processes).toEqual([
        {
          pid: 3093,
          executablePath: "/opt/pharo/pharo",
          imagePath: "/home/ada/images/MCP13/MCP13.image",
          imageName: "MCP13",
          commandLine: mcp13,
        },
      ]);
    }
  });

  it("asks PowerShell on Windows", async () => {
    const { runCommand, calls } = recordingRunner(
      JSON.stringify({
        ProcessId: 3093,
        ExecutablePath: "C:\\Program Files\\Pharo\\Pharo.exe",
        CommandLine: '"C:\\Program Files\\Pharo\\Pharo.exe" "C:\\Users\\Ada\\Images\\MCP13\\MCP13.image"',
      }),
    );

    const processes = await listNativeProcesses({ platform: "win32", runCommand });

    expect(calls[0]?.command).toBe("powershell.exe");
    expect(calls[0]?.args).toEqual(expect.arrayContaining(["-NoProfile", "-ExecutionPolicy", "Bypass"]));
    // The image's name is cut off its path by the host's rules, which know a
    // backslash only on Windows, so it is left out here.
    expect(processes).toMatchObject([
      {
        pid: 3093,
        executablePath: "C:\\Program Files\\Pharo\\Pharo.exe",
        imagePath: "C:\\Users\\Ada\\Images\\MCP13\\MCP13.image",
        commandLine: '"C:\\Program Files\\Pharo\\Pharo.exe" "C:\\Users\\Ada\\Images\\MCP13\\MCP13.image"',
      },
    ]);
  });

  it("on Windows, reads a list of records, and none from an empty answer", async () => {
    const many = recordingRunner(
      JSON.stringify([
        { ProcessId: 11, CommandLine: "Pharo.exe C:\\images\\A\\A.image" },
        { ProcessId: 12 },
        { CommandLine: "Pharo.exe C:\\images\\B\\B.image" },
      ]),
    );

    expect(await listNativeProcesses({ platform: "win32", runCommand: many.runCommand })).toMatchObject([
      { pid: 11, commandLine: "Pharo.exe C:\\images\\A\\A.image", imagePath: "C:\\images\\A\\A.image" },
    ]);
    expect(await listNativeProcesses({ platform: "win32", runCommand: recordingRunner("").runCommand })).toEqual([]);
  });

  it("refuses a platform it cannot list processes on", async () => {
    const { runCommand, calls } = recordingRunner("");

    await expect(listNativeProcesses({ platform: "aix", runCommand })).rejects.toThrow(
      "listing processes is not supported on aix",
    );
    expect(calls).toEqual([]);
  });
});
