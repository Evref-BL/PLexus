import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { storeRoot } from "../../src/home.js";
import type { ImagesContext } from "../../src/images/context.js";
import type { ArchiveLook } from "../../src/launcher/archives.js";
import type { InternalImagesOptions } from "../../src/images/context.js";
import { Images } from "../../src/images/index.js";
import type {
  Catalog,
  CatalogTemplate,
  CreateImageInput,
  LauncherProcess,
  LauncherResult,
  StartImageInput,
  StartImageResult,
} from "../../src/launcher/models.js";
import type { LauncherPort, StartedVm } from "../../src/launcher/port.js";
import type { KillGrace } from "../../src/launcher/kill.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    // Windows keeps a folder busy a moment after a process run from it
    // exits. `fs.promises.rm` retries a busy folder; Node 22's `rmSync` gives
    // up on one at once.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

export function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plexus-test-"));
  tempDirs.push(dir);
  return dir;
}

export function ok<T = undefined>(data?: T): LauncherResult<T> {
  return { ok: true, ...(data === undefined ? {} : { data }) };
}

export function failed(diagnostic: string): LauncherResult<never> {
  return { ok: false, diagnostic };
}

type Answer<I> = (input: I) => StartImageResult | Promise<StartImageResult>;

/**
 * A launcher over a temporary store: it makes image directories the way the
 * launcher lays them out, and answers for a host running what `processes`
 * says. Nothing here starts a process.
 */
export class FakeLauncher implements LauncherPort {
  readonly calls: Array<{ method: keyof LauncherPort; input: unknown }> = [];
  processes: LauncherProcess[] = [];
  templatesByCategory: Record<string, string[]> = {
    "Official distributions": ["Pharo 14.0 - 64bit"],
  };
  /** Pids a kill does not end. */
  immortal = new Set<number>();
  nextPid = 4_000;
  createAnswer?: (
    input: CreateImageInput,
  ) => LauncherResult<{ build?: string } | undefined> | Promise<LauncherResult<{ build?: string } | undefined>>;
  prepareAnswer?: Answer<StartImageInput>;
  launchAnswer?: Answer<StartImageInput>;
  /** What fetching the catalog answers, instead of `templatesByCategory`. */
  catalogAnswer?: () => LauncherResult<Catalog>;
  /** The build of each template's archive its server names now, by template name: none says nothing. */
  archiveBuilds: Record<string, string> = {};
  /** What the server of a template's archive says of it, by template name: none says nothing. */
  archives: Record<string, ArchiveLook> = {};

  constructor(readonly home: string) {}

  imageDir(name: string): string {
    return path.join(storeRoot(this.home), name);
  }

  /** A VM on that image file, as the host's process list shows one. */
  run(imagePath: string, options: { headless?: boolean; script?: string } = {}): LauncherProcess {
    const pid = this.nextPid++;
    const commandLine = [
      "/vms/140-x64/Pharo",
      options.headless === false ? undefined : "--headless",
      imagePath,
      ...(options.script ? ["eval", options.script] : []),
    ]
      .filter(Boolean)
      .join(" ");
    const vm = {
      pid,
      commandLine: `${pid} "${commandLine}"`,
      imagePath,
    };
    this.processes.push(vm);
    return vm;
  }

  async createImage(input: CreateImageInput): Promise<LauncherResult<{ build?: string }>> {
    this.calls.push({ method: "createImage", input });
    if (this.createAnswer) {
      return (await this.createAnswer(input)) as LauncherResult<{ build?: string }>;
    }
    writeLauncherImage(this.imageDir(input.image), input.image, input.template);
    const build = this.archiveBuilds[input.template];
    return ok(build === undefined ? {} : { build });
  }

  async templateBuild(input: { template: string; category: string }): Promise<string | undefined> {
    this.calls.push({ method: "templateBuild", input });
    return this.archiveBuilds[input.template];
  }

  async templateArchives(templates: readonly CatalogTemplate[]): Promise<ArchiveLook[]> {
    this.calls.push({ method: "templateArchives", input: templates.map((each) => each.name) });
    return templates.map((each) => this.archives[each.name] ?? {});
  }

  async startImage(input: StartImageInput): Promise<StartImageResult> {
    this.calls.push({ method: "startImage", input });
    if (!input.detached) {
      if (this.prepareAnswer) {
        return this.prepareAnswer(input);
      }
      const plexus = path.join(this.imageDir(input.image), "plexus");
      fs.mkdirSync(plexus, { recursive: true });
      fs.writeFileSync(path.join(plexus, "prepare-status.properties"), "status=ok\r");
      return ok();
    }
    if (this.launchAnswer) {
      return this.launchAnswer(input);
    }
    const imagePath = path.join(this.imageDir(input.image), `${input.image}.image`);
    const vm = this.run(imagePath, {
      headless: input.displayMode !== "interactive",
      ...(input.script ? { script: input.script } : {}),
    });
    writeEndpoint(this.imageDir(input.image), { port: 7001, pid: vm.pid });
    return launched(vm.pid, this.home);
  }

  /** Throws this instead of deleting nothing. */
  deleteLogsFailure?: Error;

  async deleteLaunchLogs(input: { image: string }): Promise<void> {
    this.calls.push({ method: "deleteLaunchLogs", input });
    if (this.deleteLogsFailure) {
      throw this.deleteLogsFailure;
    }
  }

  async listProcesses(): Promise<LauncherResult<{ processes: LauncherProcess[] }>> {
    this.calls.push({ method: "listProcesses", input: undefined });
    return ok({ processes: [...this.processes] });
  }

  /** Image files outside the store a VM runs, as the host's process list shows them. */
  runningFiles = new Set<string>();

  async runsImageFile(imagePath: string): Promise<boolean> {
    this.calls.push({ method: "runsImageFile", input: imagePath });
    return this.runningFiles.has(imagePath) || this.processes.some((vm) => vm.imagePath === imagePath);
  }

  async killProcess(input: { pid: number; grace?: Partial<KillGrace> }): Promise<LauncherResult> {
    this.calls.push({ method: "killProcess", input });
    if (!this.immortal.has(input.pid)) {
      this.processes = this.processes.filter((vm) => vm.pid !== input.pid);
    }
    return ok();
  }

  startedVm(pid: number): StartedVm {
    const runs = () => this.processes.some((vm) => vm.pid === pid);
    return {
      runs,
      end: async (grace) => void (runs() && (await this.killProcess({ pid, grace }))),
      killNow: () => (this.processes = this.processes.filter((vm) => vm.pid !== pid)),
    };
  }

  async catalog(input?: { refresh?: boolean }): Promise<LauncherResult<Catalog>> {
    this.calls.push({ method: "catalog", input });
    return (
      this.catalogAnswer?.() ??
      ok({
        groups: Object.entries(this.templatesByCategory).map(([name, templates]) => ({
          name,
          templates: templates.map((template) => ({ name: template, url: `https://example.org/${template}.zip` })),
        })),
      })
    );
  }

  called(method: keyof LauncherPort): unknown[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.input);
  }
}

export function launched(pid: number, home: string): StartImageResult {
  const logs = path.join(home, "profiles", "logs");
  return {
    ...ok(),
    launch: {
      vmId: "140-x64",
      vmDirectory: "/vms/140-x64",
      vmUpdated: false,
      pid,
      logs: { stdout: path.join(logs, "launch.out.log"), stderr: path.join(logs, "launch.err.log") },
    },
  };
}

/** An image directory as the launcher makes one from a template. */
export function writeLauncherImage(dir: string, name: string, template = "Pharo 14.0 - 64bit"): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.image`), "image");
  fs.writeFileSync(path.join(dir, `${name}.changes`), "changes");
  fs.writeFileSync(path.join(dir, "Pharo14.0-64bit.sources"), "sources");
  fs.writeFileSync(path.join(dir, "pharo.version"), "140");
  fs.writeFileSync(
    path.join(dir, "meta-inf.ston"),
    [
      "PhLImage {",
      "\t#file : FileLocator {",
      "\t\t#origin : #launcherImagesLocation,",
      `\t\t#path : RelativePath [ '${name}', '${name}.image' ]`,
      "\t},",
      "\t#originTemplate : PhLRemoteTemplate {",
      `\t\t#name : '${template}',`,
      "\t\t#url : ZnUrl { #scheme : #https, #host : 'files.pharo.org' }",
      "\t},",
      "\t#pharoVersion : '140'",
      "}",
    ].join("\n"),
  );
}

/** The endpoint file a start script writes, with the lines it adds after the pid, such as what it says of telemetry. */
export function writeEndpoint(dir: string, endpoint: { port: number; pid?: number; more?: string[] }): void {
  fs.mkdirSync(path.join(dir, "plexus"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plexus", "endpoint.properties"),
    `transport=http\rhost=127.0.0.1\rport=${endpoint.port}\rpath=/\r${
      endpoint.pid === undefined ? "" : `pid=${endpoint.pid}\r`
    }${(endpoint.more ?? []).map((line) => `${line}\r`).join("")}`,
  );
}

/**
 * A context on a clock that only sleeping moves, so a start that waits 30 s
 * for a VM takes no time at all.
 */
export function testContext(
  home: string,
  launcher: LauncherPort,
  overrides: Partial<ImagesContext> = {},
): ImagesContext & { clock: { now: number } } {
  const clock = { now: Date.parse("2026-11-13T12:00:00Z") };
  return {
    home,
    telemetry: false,
    launcher: () => launcher,
    ping: async () => true,
    listTools: async () => [],
    callTool: async () => {
      throw new Error("No image answers in this test.");
    },
    sleep: async (ms) => {
      clock.now += ms;
    },
    now: () => clock.now,
    pollMs: 250,
    vmAppearMs: 30_000,
    quitWaitMs: 3_000,
    stopWaitMs: 10_000,
    saveWaitMs: 60_000,
    clock,
    ...overrides,
  };
}

/** An `Images` on a fake launcher: the launcher is not a public option, so tests pass it through the internal type. */
export function imagesWith(options: InternalImagesOptions): Images {
  return new Images(options);
}
