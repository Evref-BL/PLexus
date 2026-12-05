import fs from "node:fs";
import path from "node:path";

/**
 * A VM that runs wherever Node does: the slot's executable is Node itself,
 * under the name a Pharo VM has, and the image file it is given is the
 * program it runs, Node taking its first argument for its script. So the
 * process list shows a VM on the image, and a kill ends a real process tree,
 * on Windows as elsewhere. Node refuses `--headless`, so a start of it opens
 * its window, as `display: "interactive"` asks.
 *
 * The program writes `cwd=` and `args=` lines, the arguments being what the
 * VM was given from the image file on. The script it is given, or the
 * behaviour its image was written with, says what it does then:
 *
 * - `fail`: writes a VM error and exits with 3;
 * - `hang`: starts a process that holds its output, and runs on;
 * - `stubborn`: the same, both ignoring the request to stop;
 * - `serve`: answers MCP over HTTP, writes its endpoint as an image's start
 *   does, and quits once asked to evaluate a quit;
 * - anything else: exits with 0.
 *
 * A process it starts writes its pid to `child.pid` beside the image.
 */
export function installFakeVm(vmDirectory: string): string {
  fs.mkdirSync(vmDirectory, { recursive: true });
  const vm = path.join(vmDirectory, process.platform === "win32" ? "Pharo.exe" : "pharo");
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

export type FakeVmBehaviour = "serve";

/** Writes the image file the fake VM runs. */
export function writeFakeImage(imagePath: string, behaviour?: FakeVmBehaviour): void {
  fs.mkdirSync(path.dirname(imagePath), { recursive: true });
  fs.writeFileSync(imagePath, fakeVmProgram(behaviour));
}

/** The pid `child.pid` beside the image says, once the fake VM wrote it. */
export function childPid(imagePath: string): number | undefined {
  try {
    const pid = Number(fs.readFileSync(path.join(path.dirname(imagePath), "child.pid"), "utf8"));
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
  const behaviour = ${JSON.stringify(behaviour ?? "")} || ["fail", "stubborn", "hang"].find((each) => (args.at(-1) ?? "").includes(each));
  const runOn = () => setInterval(() => undefined, 1_000);
  const startChild = (ignoresStop) => {
    const code = (ignoresStop ? "process.on('SIGTERM', () => undefined);" : "") + "setInterval(() => undefined, 1000);";
    const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "inherit", "inherit"] });
    fs.writeFileSync(path.join(directory, "child.pid"), String(child.pid));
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
  } else if (behaviour === "serve") {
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
