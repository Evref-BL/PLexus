import fs from "node:fs";
import path from "node:path";

/**
 * A VM that runs wherever Node does: the slot's executable is Node itself,
 * under the name a Pharo VM has, and the image file it is given is the
 * program it runs, Node taking its first argument for its script. So the
 * process list shows a VM on the image, and a kill ends a real process tree,
 * on Windows as elsewhere. Node refuses `--headless`, so a start of it opens
 * its window, as `display: "interactive"` asks, unless it was installed to
 * take the flag.
 *
 * The program writes `cwd=` and `args=` lines, the arguments being what the
 * VM was given from the image file on. The script it is given, or the
 * behaviour its image was written with, says what it does then:
 *
 * - `fail`: writes a VM error and exits with 3;
 * - `hang`: starts a process that holds its output, and runs on;
 * - `stubborn`: the same, both ignoring the request to stop;
 * - `daemon`: starts a process that, asked to stop, writes `ppid=` and the
 *   pid of its parent then to `daemon.log`, cleans up a while, and writes
 *   `cleaned`, as a daemon unmounting would; the VM itself takes a moment
 *   to end once asked;
 * - `serve`: answers MCP over HTTP, writes its endpoint as an image's start
 *   does, and quits once asked to evaluate a quit;
 * - `deaf`: the same, but never answers a tool call;
 * - `parent`: serves, and starts a process that ignores the request to stop;
 * - `immovable`: the same, the VM ignoring the request to stop too;
 * - anything else: exits with 0.
 *
 * A VM that starts a process writes its own pid to `vm.pid` beside the
 * image, and the process writes its own to `child.pid` once it takes
 * signals as it means to.
 */
export function installFakeVm(vmDirectory: string, options: { headless?: boolean } = {}): string {
  fs.mkdirSync(vmDirectory, { recursive: true });
  const vm = path.join(vmDirectory, process.platform === "win32" ? "Pharo.exe" : "pharo");
  if (options.headless === true) {
    // POSIX only: a script that leaves the flag out and runs Node under a
    // name the process list takes for a VM's.
    fs.symlinkSync(process.execPath, path.join(vmDirectory, "pharo-node"));
    fs.writeFileSync(vm, '#!/bin/sh\n[ "$1" = --headless ] && shift\nexec "$(dirname "$0")/pharo-node" "$@"\n', { mode: 0o755 });
    return vm;
  }
  if (process.platform !== "win32") {
    fs.symlinkSync(process.execPath, vm);
    return vm;
  }
  try {
    fs.linkSync(process.execPath, vm);
  } catch {
    // Another volume, where no hard link goes.
    fs.copyFileSync(process.execPath, vm);
  }
  return vm;
}

export type FakeVmBehaviour = "serve" | "deaf" | "hang" | "daemon" | "parent" | "immovable";

/** Writes the image file the fake VM runs. */
export function writeFakeImage(imagePath: string, behaviour?: FakeVmBehaviour): void {
  fs.mkdirSync(path.dirname(imagePath), { recursive: true });
  fs.writeFileSync(imagePath, fakeVmProgram(behaviour));
}

/** The pid of the process the fake VM started, once it wrote it beside the image. */
export function childPid(imagePath: string): number | undefined {
  return pidIn(path.join(path.dirname(imagePath), "child.pid"));
}

/** The pid of the fake VM that started a process, once it wrote it beside the image. */
export function vmPid(imagePath: string): number | undefined {
  return pidIn(path.join(path.dirname(imagePath), "vm.pid"));
}

function pidIn(file: string): number | undefined {
  try {
    const pid = Number(fs.readFileSync(file, "utf8"));
    return pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Dynamic imports only, which a CommonJS script and a module both take,
// whatever Node makes of a file named .image.
function fakeVmProgram(behaviour: FakeVmBehaviour | undefined): string {
  return `(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const http = await import("node:http");
  const { spawn } = await import("node:child_process");
  const image = process.argv[1];
  const args = process.argv.slice(1);
  const directory = path.dirname(image);
  process.stdout.write("cwd=" + process.cwd() + "\\nargs=" + args.join(" ") + "\\n");
  const behaviour = ${JSON.stringify(behaviour ?? "")} || ["fail", "stubborn", "hang", "daemon"].find((each) => (args.at(-1) ?? "").includes(each));
  const runOn = () => setInterval(() => undefined, 1_000);
  const daemonLog = JSON.stringify(path.join(directory, "daemon.log"));
  const daemon =
    "const fs = require('node:fs'); const { EOL } = require('node:os'); process.on('SIGTERM', () => {" +
    " fs.appendFileSync(" + daemonLog + ", 'ppid=' + process.ppid + EOL);" +
    " setTimeout(() => { fs.appendFileSync(" + daemonLog + ", 'cleaned' + EOL); process.exit(0); }, 300); });";
  // The process writes its pid itself, once it takes signals as it means to.
  const childPidFile = JSON.stringify(path.join(directory, "child.pid"));
  const startChild = (ignoresStop, code = (ignoresStop ? "process.on('SIGTERM', () => undefined);" : "")) => {
    code += "require('node:fs').writeFileSync(" + childPidFile + ", String(process.pid)); setInterval(() => undefined, 1000);";
    spawn(process.execPath, ["-e", code], { stdio: ["ignore", "inherit", "inherit"] });
    fs.writeFileSync(path.join(directory, "vm.pid"), String(process.pid));
  };
  if (behaviour === "fail") {
    process.stderr.write("VM Error: it failed\\n");
    process.exitCode = 3;
  } else if (behaviour === "stubborn") {
    process.on("SIGTERM", () => undefined);
    startChild(true);
    runOn();
  } else if (behaviour === "hang") {
    startChild(false);
    runOn();
  } else if (behaviour === "daemon") {
    process.on("SIGTERM", () => setTimeout(() => process.exit(0), 100));
    startChild(false, daemon);
    runOn();
  } else if (["serve", "deaf", "parent", "immovable"].includes(behaviour)) {
    if (behaviour === "immovable") process.on("SIGTERM", () => undefined);
    if (behaviour === "parent" || behaviour === "immovable") startChild(true);
    const server = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const message = JSON.parse(body);
        if (message.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        const result =
          message.method === "tools/list" ? { tools: [] } :
          message.method === "tools/call" ? { content: [{ type: "text", text: "done" }] } : {};
        if (behaviour === "deaf" && message.method === "tools/call") {
          return;
        }
        const quits = message.method === "tools/call" && String(message.params?.arguments?.code ?? "").includes("andQuit: true");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), () => quits && process.exit(0));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      fs.mkdirSync(path.join(directory, "plexus"), { recursive: true });
      fs.writeFileSync(
        path.join(directory, "plexus", "endpoint.properties"),
        "transport=http\\nhost=127.0.0.1\\nport=" + server.address().port + "\\npath=/\\npid=" + process.pid + "\\n",
      );
    });
  }
})();
`;
}
