import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli, type CliDependencies, type CliImages } from "../src/commandLine.js";
import { PlexusError } from "../src/errors.js";
import { Images } from "../src/images/index.js";
import { scopeOfProject } from "../src/images/names.js";
import type { PlexusMcpServerOptions } from "../src/mcp/server.js";
import type { ImagesOptions, ImageToolResult } from "../src/types.js";

function harness(env: NodeJS.ProcessEnv = {}, stdin = "") {
  const out: string[] = [];
  const err: string[] = [];
  const opened: ImagesOptions[] = [];
  const calls: unknown[][] = [];
  const served: PlexusMcpServerOptions[] = [];
  const images: CliImages = {
    templates: async () => {
      calls.push(["templates"]);
      return [];
    },
    answering: () => undefined,
    callSent: () => ({ time: 1, crashFileSize: 2 }),
    imageEnd: async (name, sent) => {
      calls.push(["imageEnd", name, sent]);
      return name === "used" ? { error: { time: 0, error: "Halt", frames: ["Game>>tick"], more: false } } : {};
    },
    processFailures: (name) =>
      name === "failing" ? { failures: [{ error: "ZeroDivide", process: "probe", priority: 30, frames: ["SmallInteger>>/"], times: 1 }], others: 0 } : undefined,
    used: () => undefined,
    callEnded: () => undefined,
    useEnded: () => undefined,
    endpoint: async (name) => {
      if (name === "stopped") {
        throw new PlexusError("not-running", "Image stopped is not running.");
      }
      return { url: `http://${name}/` };
    },
    list: async (name?: string) => {
      calls.push(["list", name]);
      if (name === "gone") {
        throw new PlexusError("no-such-image", "There is no image gone.");
      }
      if (name === "used") {
        const times = { firstUsed: "2026-12-16T08:00:00.000Z", lastUsed: "2026-12-16T08:00:01.000Z" };
        const calls = [{ tool: "test_run", started: times.firstUsed, ended: times.lastUsed }];
        return [{ name, path: "/x", state: "stopped", running: false, pids: [], sessions: [{ id: "one", ...times, calls }] }];
      }
      return name === "busy" ? [{ name, path: "/x", state: "running", running: true, pids: [1] }] : [];
    },
    logs: async (name, options) => {
      calls.push(["logs", name, options]);
      return [];
    },
    create: async (name, options) => {
      calls.push(["create", name, options]);
      return { name, path: "/x", state: "stopped", running: false, pids: [], seconds: 1 };
    },
    start: async (name, options) => {
      calls.push(["start", name, options]);
      return { name, pids: [1], endpoint: { url: "http://127.0.0.1:1/" }, display: "headless", seconds: 1 };
    },
    stop: async (name, options) => {
      calls.push(["stop", name, options]);
      return { name, killed: [] };
    },
    delete: async (name) => {
      calls.push(["delete", name]);
      throw new PlexusError("image-running", "Image dev is running as pid 7. Stop it before deleting it.", { pids: [7] });
    },
  };
  const dependencies: CliDependencies = {
    images: (options) => {
      opened.push(options);
      return images;
    },
    serveMcp: async (options) => {
      served.push(options);
    },
    callTool: async (endpoint, tool, args): Promise<ImageToolResult> => {
      calls.push(["call", endpoint.url, tool, args]);
      if (tool === "hangs") {
        throw Object.assign(new Error("MCP request timed out after 60000ms"), { kind: "timeout", waitedMs: 60_000 });
      }
      if (tool === "quits") {
        throw Object.assign(new Error("socket hang up"), { kind: "closed" });
      }
      return tool === "screen_capture"
        ? { content: [{ type: "text", text: "The screen" }, { type: "image", data: "AA==", mimeType: "image/png" }] }
        : { content: [{ type: "text", text: "one\ntwo" }], ...(tool === "fails" ? { isError: true } : {}) };
    },
  };
  const run = (...argv: string[]) =>
    runCli(argv, { stdout: (text) => out.push(text), stderr: (text) => err.push(text), stdin: async () => stdin, env }, dependencies);
  return {
    run,
    calls,
    opened,
    served,
    stdout: () => out.join(""),
    printed: () => [...out],
    stderr: () => err.join(""),
  };
}

describe("plexus", () => {
  it("lists an image's sessions without their calls", async () => {
    const cli = harness();
    expect(await cli.run("image", "list", "used")).toBe(0);
    expect(JSON.parse(cli.stdout())).toMatchObject([{ name: "used", sessions: [{ id: "one" }] }]);
    expect(cli.stdout()).not.toContain("calls");
  });

  it("runs each image verb with what its options say", async () => {
    const cli = harness();
    expect(await cli.run("image", "list")).toBe(0);
    expect(await cli.run("image", "list", "dev")).toBe(0);
    expect(await cli.run("image", "templates")).toBe(0);
    expect(
      await cli.run("image", "create", "mcp", "--template", "Pharo 14.0", "--category=Official", "--script", "load.st", "--every-start"),
    ).toBe(0);
    expect(await cli.run("image", "create", "plain")).toBe(0);
    expect(await cli.run("image", "create", "probe", "--template", "12", "--disposable")).toBe(0);
    expect(await cli.run("image", "create", "nightly", "--template", "development", "--fresh")).toBe(0);
    expect(await cli.run("image", "start", "dev", "--display", "interactive", "--timeout", "90")).toBe(0);
    expect(await cli.run("image", "start", "dev")).toBe(0);
    expect(await cli.run("image", "stop", "dev")).toBe(0);
    expect(await cli.run("image", "stop", "dev", "--save")).toBe(0);
    expect(await cli.run("image", "logs")).toBe(0);
    expect(await cli.run("image", "logs", "dev", "--from", "2026-11-03T14:00:00Z", "--to=2026-11-03T15:00:00Z")).toBe(0);

    expect(cli.calls).toEqual([
      ["list", undefined],
      ["list", "dev"],
      ["templates"],
      ["create", "mcp", { template: "Pharo 14.0", category: "Official", script: "load.st", everyStart: true }],
      ["create", "plain", {}],
      ["create", "probe", { template: "12", disposable: true }],
      ["create", "nightly", { template: "development", fresh: true }],
      ["start", "dev", { display: "interactive", timeoutMs: 90_000 }],
      ["start", "dev", {}],
      ["stop", "dev", {}],
      ["stop", "dev", { save: true }],
      ["logs", undefined, {}],
      ["logs", "dev", { from: "2026-11-03T14:00:00Z", to: "2026-11-03T15:00:00Z" }],
    ]);
    expect(cli.printed().slice(0, 3).map((text) => JSON.parse(text))).toEqual([[], [], []]);
  });

  it("calls a tool of an image and prints the text it answered, with exit status 1 when the tool failed", async () => {
    const cli = harness({}, `{"code": "'a' , 'b'"}\n`);
    expect(await cli.run("image", "call", "dev", "evaluate", '{"code": "6 * 7"}')).toBe(0);
    expect(await cli.run("image", "call", "dev", "evaluate", "-")).toBe(0);
    expect(await cli.run("image", "call", "dev", "fails")).toBe(1);
    expect(await cli.run("image", "call", "dev", "screen_capture")).toBe(0);
    expect(cli.calls).toEqual([
      ["call", "http://dev/", "evaluate", { code: "6 * 7" }],
      ["call", "http://dev/", "evaluate", { code: "'a' , 'b'" }],
      ["call", "http://dev/", "fails", {}],
      ["call", "http://dev/", "screen_capture", {}],
    ]);
    expect(cli.printed()).toEqual([
      "one\ntwo\n",
      "one\ntwo\n",
      "one\ntwo\n",
      'The screen\n{"type":"image","data":"AA==","mimeType":"image/png"}\n',
    ]);
  });

  it("says of a call that got no answer whether the image may still work on it", async () => {
    const cli = harness();
    expect(await cli.run("image", "call", "busy", "hangs")).toBe(1);
    expect(JSON.parse(cli.stdout())).toEqual({
      ok: false,
      error: expect.stringMatching(/^Image busy did not answer hangs within 60 s, and still runs: it may still be working on the call\./),
    });
  });

  it("says the error an image quit on during a call, with its stack", async () => {
    const cli = harness();
    expect(await cli.run("image", "call", "used", "quits")).toBe(1);
    expect(JSON.parse(cli.stdout())).toEqual({
      ok: false,
      error: [
        "Image used quit before answering quits, on an error no handler took: Halt. Start it with image_start; it starts as it was last saved.",
        "Stack:",
        "  Game>>tick",
      ].join("\n"),
    });
    expect(cli.calls).toContainEqual(["imageEnd", "used", { time: 1, crashFileSize: 2 }]);
  });

  it("says after an answer which processes of the image failed", async () => {
    const cli = harness();
    expect(await cli.run("image", "call", "failing", "evaluate")).toBe(0);
    expect(cli.stdout()).toMatch(
      /\nAn error no handler took ended a process of image failing, and not the image:\nZeroDivide, in process probe, priority 30\n  SmallInteger>>\/\n$/,
    );
  });

  it("calls nothing in an image that is not running, or with arguments it cannot read", async () => {
    const cli = harness();
    expect(await cli.run("image", "call", "stopped", "evaluate")).toBe(1);
    expect(JSON.parse(cli.stdout())).toMatchObject({ ok: false, code: "not-running" });
    for (const [argv, message] of [
      [["dev"], "Missing the tool name"],
      [[], "Missing the image name"],
      [["dev", "evaluate", "{code: 1}"], "The arguments are not JSON: "],
      [["dev", "evaluate", "[1]"], "The arguments are a JSON object, with a key for each"],
      [["dev", "evaluate", "{}", "{}"], "Unexpected argument {}"],
    ] as const) {
      const refused = harness();
      expect(await refused.run("image", "call", ...argv), message).toBe(2);
      expect(refused.stderr()).toContain(`plexus: ${message}`);
      expect(refused.stderr()).toContain("plexus image call <name> <tool> [<arguments>]");
      expect(refused.calls).toEqual([]);
    }
    expect(cli.calls).toEqual([]);
  });

  it("reads no Pharo Launcher directory: PLexus runs without it", async () => {
    const cli = harness({ PHARO_LAUNCHER_DIR: "/opt/pharo-launcher" });
    await cli.run("image", "list");
    expect(cli.opened).toEqual([{}]);
  });

  it("says its version", async () => {
    const cli = harness();
    expect(await cli.run("--version")).toBe(0);
    expect(cli.stdout()).toMatch(/^\d+\.\d+\.\d+\S*\n$/);
  });

  it("takes the home and the scope from options, else from the environment", async () => {
    const cli = harness({ PLEXUS_HOME: "/env/home", PLEXUS_SCOPE: "EnvScope" });
    await cli.run("image", "list");
    await cli.run("image", "list", "--home", "/flag/home", "--scope=FlagScope");
    expect(cli.opened).toEqual([
      { home: "/env/home", scope: "EnvScope" },
      { home: "/flag/home", scope: "FlagScope" },
    ]);
  });

  it("enrolls images in telemetry with --telemetry, else with PLEXUS_TELEMETRY at 1 or true", async () => {
    const cases: Array<[string[], NodeJS.ProcessEnv, ImagesOptions]> = [
      [["image", "list", "--telemetry"], {}, { telemetry: true }],
      [["mcp", "--telemetry", "--scope", "S"], {}, { scope: "S", telemetry: true }],
      [["image", "start", "dev"], { PLEXUS_TELEMETRY: "1" }, { telemetry: true }],
      [["image", "create", "dev", "--template", "T"], { PLEXUS_TELEMETRY: "True" }, { telemetry: true }],
      [["image", "list"], { PLEXUS_TELEMETRY: "0" }, {}],
      [["image", "list"], { PLEXUS_TELEMETRY: "yes" }, {}],
      [["image", "list"], {}, {}],
    ];
    for (const [argv, env, options] of cases) {
      const cli = harness(env);
      expect(await cli.run(...argv), argv.join(" ")).toBe(0);
      expect(cli.opened, `${argv.join(" ")} ${JSON.stringify(env)}`).toEqual([options]);
    }
    const flagged = harness();
    expect(await flagged.run("image", "list", "--telemetry=yes")).toBe(2);
  });

  it("has plexus mcp, given no project nor scope, learn its project from the host", async () => {
    const cli = harness();
    expect(await cli.run("mcp", "--telemetry")).toBe(0);
    expect(cli.opened).toEqual([]);
    const [served] = cli.served;
    expect(served.images).toBeUndefined();
    expect(served.scope).toBeUndefined();
    expect(served.project).toBeUndefined();
    // The images of the project it learns keep what the command line said.
    served.imagesIn("HelloWorld");
    expect(cli.opened).toEqual([{ scope: "HelloWorld", telemetry: true }]);
  });

  it("has plexus mcp learn its project from the host when the variable --project-env names is unset or empty", async () => {
    // process.env answers Object.prototype's names too, with no string.
    const cases: Array<[NodeJS.ProcessEnv, string]> = [
      [{}, "PROJECT_DIR"],
      [{ PROJECT_DIR: " " }, "PROJECT_DIR"],
      [{}, "constructor"],
    ];
    for (const [env, variable] of cases) {
      const cli = harness(env);
      expect(await cli.run("mcp", "--project-env", variable), `${variable} ${JSON.stringify(env)}`).toBe(0);
      expect(cli.opened).toEqual([]);
      for (const served of cli.served) {
        expect(served.images).toBeUndefined();
        expect(served.project).toBeUndefined();
      }
    }
  });

  it("refuses an empty scope rather than reading it as none", async () => {
    const cases: Array<[string[], NodeJS.ProcessEnv]> = [
      [["image", "list", "--scope", ""], {}],
      [["image", "list", "--scope="], {}],
      [["image", "list"], { PLEXUS_SCOPE: "" }],
      [["mcp", "--scope", ""], {}],
      [["mcp"], { PLEXUS_SCOPE: "" }],
    ];
    for (const [argv, env] of cases) {
      const out: string[] = [];
      let served = false;
      const code = await runCli(
        [...argv, "--home", "/nonexistent/plexus-home"],
        { stdout: (text) => out.push(text), stderr: () => undefined, stdin: async () => "", env },
        {
          images: (options) => new Images(options),
          callTool: async () => ({ content: [] }),
          serveMcp: async () => {
            served = true;
          },
        },
      );
      const label = `${argv.join(" ")} ${JSON.stringify(env)}`;
      expect(code, label).toBe(1);
      expect(JSON.parse(out.join("")), label).toMatchObject({ ok: false, code: "invalid-name" });
      expect(served, label).toBe(false);
    }
  });

  it("prints a refusal as JSON on stdout and exits 1", async () => {
    const cli = harness();
    expect(await cli.run("image", "delete", "dev")).toBe(1);
    expect(JSON.parse(cli.stdout())).toEqual({
      ok: false,
      code: "image-running",
      error: "Image dev is running as pid 7. Stop it before deleting it.",
      details: { pids: [7] },
    });

    const again = harness();
    expect(await again.run("image", "list", "gone")).toBe(1);
    expect(JSON.parse(again.stdout())).toEqual({ ok: false, code: "no-such-image", error: "There is no image gone." });
  });

  it("refuses a command line it cannot read, with the command's usage, and exits 2", async () => {
    const cases: Array<[string[], string]> = [
      [["image", "start"], "Missing the image name"],
      [["image", "start", "a", "b"], "Unexpected argument b"],
      [["image", "list", "--project-path", "."], "Unknown option --project-path"],
      [["image", "stop", "dev", "--template", "T"], "Unknown option --template"],
      [["image", "stop", "dev", "--save=yes"], "--save takes no value"],
      [["image", "create", "dev", "--template"], "--template needs a value"],
      [["image", "create", "dev", "--template", "T", "--every-start=yes"], "--every-start takes no value"],
      [["image", "start", "dev", "--display", "fullscreen"], "--display is headless or interactive"],
      [["image", "start", "dev", "--timeout", "soon"], "--timeout is a number of seconds"],
      [["image", "add", "dev"], "Unknown image command add"],
      [["project", "open"], "Unknown command project"],
      [["image_stop", "dev"], "image_stop is plexus image stop here."],
      [["image_templates"], "image_templates is plexus image templates here."],
      [["mcp", "pharo-launcher"], "Unexpected argument pharo-launcher"],
      [["image", "toString"], "Unknown image command toString"],
      [["image", "__proto__"], "Unknown image command __proto__"],
      [["image", "list", "-x"], "Unknown option -x"],
      [["image", "list", "--home", ""], "--home needs a directory"],
      [["mcp", "--project", ""], "--project needs a directory"],
      [
        ["mcp", "--project", "${CLAUDE_PROJECT_DIR}"],
        "--project ${CLAUDE_PROJECT_DIR} is a variable the host did not expand: pass the project's directory",
      ],
      [["mcp", "--project", "/work/a", "--project-env", "PROJECT_DIR"], "--project and --project-env both give the project: give one"],
      [["mcp", "--project-env", ""], "--project-env needs a variable's name"],
      [
        ["image", "list", "--project-env", "PROJECT_DIR"],
        "--project-env PROJECT_DIR names a variable the host did not set: pass the one that holds the project's directory",
      ],
      [
        ["image", "list", "--project-env", "constructor"],
        "--project-env constructor names a variable the host did not set: pass the one that holds the project's directory",
      ],
      [["mcp", "--project-env", "/work/a"], "--project-env /work/a is a directory, not a variable's name: pass it with --project"],
      [["image", "create", "dev", "--every-start"], "--every-start needs --script"],
    ];
    for (const [argv, message] of cases) {
      const cli = harness();
      expect(await cli.run(...argv), argv.join(" ")).toBe(2);
      expect(cli.stderr(), argv.join(" ")).toContain(`plexus: ${message}\n`);
      expect(cli.stdout()).toBe("");
      expect(cli.calls).toEqual([]);
    }
  });

  it("says which command an image tool is, with its usage", async () => {
    const cli = harness();
    expect(await cli.run("image_start", "dev")).toBe(2);
    expect(cli.stderr()).toBe(
      "plexus: image_start is plexus image start here.\n\nplexus image start <name> [--display interactive] [--timeout <seconds>]\n",
    );
  });

  it("explains itself and each command", async () => {
    const cli = harness();
    expect(await cli.run("--help")).toBe(0);
    expect(cli.stdout()).toContain("plexus image create <name> [--template <t> [--category <c>] [--fresh] | --from <image>]");
    expect(cli.stdout()).toContain("plexus mcp");

    const start = harness();
    expect(await start.run("image", "start", "--help")).toBe(0);
    expect(start.stdout()).toMatch(/^Usage: plexus image start <name> \[--display interactive\] \[--timeout <seconds>\] \[--home <dir>\] \[--scope <prefix> \| --project <dir> \| --project-env <name>\]/);

    const bare = harness();
    expect(await bare.run()).toBe(2);
    expect(bare.stderr()).toContain("Usage:");
  });

  it("takes the scope from the project's directory when neither --scope nor PLEXUS_SCOPE gives one, and its name alone as the earlier one", async () => {
    const cli = harness();
    await cli.run("mcp", "--project", "/work/Pharo4Agents");
    await cli.run("image", "list", "--project=/work/my app (2)/");
    await cli.run("image", "list", "--project", "/work/--");
    await cli.run("image", "list", "--project", "/work/Pharo4Agents", "--scope", "Other");
    await cli.run("image", "list");
    const env = harness({ PLEXUS_SCOPE: "EnvScope" });
    await env.run("mcp", "--project", "/work/Pharo4Agents");
    // The project is not read when the scope is given another way.
    await env.run("mcp", "--project", "${PROJECT_DIR}");
    expect(cli.opened).toEqual([
      { scope: scopeOfProject("/work/Pharo4Agents"), earlierScope: "Pharo4Agents" },
      { scope: scopeOfProject("/work/my app (2)/"), earlierScope: "my_app_2" },
      { scope: scopeOfProject("/work/--"), earlierScope: "default" },
      { scope: "Other" },
      {},
    ]);
    expect(env.opened).toEqual([{ scope: "EnvScope" }, { scope: "EnvScope" }]);
    // Given, the project is also the one whose checkout a created image attaches, as an absolute path.
    const absolute = path.resolve("/work/Pharo4Agents");
    expect(cli.served.map(({ project }) => project)).toEqual([absolute]);
    expect(env.served.map(({ project }) => project)).toEqual([absolute, undefined]);
    const relative = harness();
    await relative.run("mcp", "--project", "work/app");
    expect(relative.served[0]?.project).toBe(path.resolve("work/app"));
  });

  it("starts with the display PLEXUS_DISPLAY gives when the command names none", async () => {
    const cli = harness({ PLEXUS_DISPLAY: " Interactive " });
    expect(await cli.run("image", "start", "dev")).toBe(0);
    expect(await cli.run("image", "start", "dev", "--display", "headless")).toBe(0);
    expect(await cli.run("mcp")).toBe(0);
    expect(cli.calls.filter(([method]) => method === "start")).toEqual([
      ["start", "dev", { display: "interactive" }],
      ["start", "dev", { display: "headless" }],
    ]);
    expect(cli.served[0]?.display).toBe("interactive");

    const unset = harness({ PLEXUS_DISPLAY: "" });
    expect(await unset.run("mcp")).toBe(0);
    expect(unset.served[0]?.display).toBeUndefined();

    const unknown = harness({ PLEXUS_DISPLAY: "fullscreen" });
    expect(await unknown.run("mcp")).toBe(2);
    expect(unknown.stderr()).toContain("plexus: PLEXUS_DISPLAY is headless or interactive, not fullscreen\n");
    // Only a start reads it.
    expect(await unknown.run("image", "list")).toBe(0);
  });

  it("takes the project's directory from the environment variable --project-env names", async () => {
    const cli = harness({ PROJECT_DIR: "/work/Pharo4Agents" });
    expect(await cli.run("mcp", "--project-env", "PROJECT_DIR")).toBe(0);
    expect(await cli.run("image", "list", "--project-env=PROJECT_DIR")).toBe(0);
    const project = { scope: scopeOfProject("/work/Pharo4Agents"), earlierScope: "Pharo4Agents" };
    expect(cli.opened).toEqual([project, project]);

    const blank = harness({ PROJECT_DIR: " " });
    expect(await blank.run("image", "list", "--project-env", "PROJECT_DIR")).toBe(2);
    expect(blank.stderr()).toContain("plexus: --project-env PROJECT_DIR is empty: the host gave no project directory\n");

    const unexpanded = harness({ PROJECT_DIR: "${workspaceFolder}" });
    expect(await unexpanded.run("mcp", "--project-env", "PROJECT_DIR")).toBe(2);
    expect(unexpanded.stderr()).toContain("plexus: --project-env PROJECT_DIR holds ${workspaceFolder}, a variable the host did not expand\n");

    // The variable is not read when the scope is given another way.
    const scoped = harness({ PLEXUS_SCOPE: "EnvScope" });
    expect(await scoped.run("mcp", "--project-env", "PROJECT_DIR")).toBe(0);
    expect(scoped.opened).toEqual([{ scope: "EnvScope" }]);
    const given = harness();
    expect(await given.run("mcp", "--project-env", "PROJECT_DIR", "--scope", "Given")).toBe(0);
    expect(given.opened).toEqual([{ scope: "Given" }]);
  });

  it("serves MCP in the scope given at launch, saying whether it enrolls the images in telemetry", async () => {
    const cli = harness({ PLEXUS_SCOPE: "Pharo4Agents" });
    expect(await cli.run("mcp")).toBe(0);
    expect(cli.opened).toEqual([{ scope: "Pharo4Agents" }]);
    expect(cli.served[0]?.scope).toBe("Pharo4Agents");
    expect(cli.served.map(({ telemetry, endpointNamed }) => [telemetry, endpointNamed])).toEqual([[false, false]]);

    const enrolled = harness({ PLEXUS_TELEMETRY: "1" });
    expect(await enrolled.run("mcp")).toBe(0);
    expect(enrolled.served.map(({ telemetry, endpointNamed }) => [telemetry, endpointNamed])).toEqual([[true, false]]);

    const sending = harness({ PLEXUS_TELEMETRY: "1", OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" });
    expect(await sending.run("mcp")).toBe(0);
    expect(sending.served.map(({ telemetry, endpointNamed }) => [telemetry, endpointNamed])).toEqual([[true, true]]);

    // An endpoint the settings send nothing to is none, as PLexus's own SDK reads them.
    for (const off of [{ OTEL_SDK_DISABLED: "true" }, { OTEL_TRACES_EXPORTER: "none" }]) {
      const unsent = harness({ PLEXUS_TELEMETRY: "1", OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", ...off });
      expect(await unsent.run("mcp")).toBe(0);
      expect(unsent.served.map(({ telemetry, endpointNamed }) => [telemetry, endpointNamed]), JSON.stringify(off)).toEqual([[true, false]]);
    }
  });

  it("serves MCP the images of another scope, or of every scope, in the same home", async () => {
    const cli = harness({ PLEXUS_HOME: "/env/home" });
    expect(await cli.run("mcp", "--project", "/work/Pharo4Agents", "--telemetry")).toBe(0);
    const [served] = cli.served;
    served!.imagesIn("scratch_x");
    served!.imagesIn("scratch_x.0123abcd", "scratch_x");
    served!.imagesIn(undefined);
    expect(served!.earlierScope).toBe("Pharo4Agents");
    expect(cli.opened).toEqual([
      { home: "/env/home", scope: scopeOfProject("/work/Pharo4Agents"), earlierScope: "Pharo4Agents", telemetry: true },
      { home: "/env/home", scope: "scratch_x", telemetry: true },
      { home: "/env/home", scope: "scratch_x.0123abcd", earlierScope: "scratch_x", telemetry: true },
      { home: "/env/home", telemetry: true },
    ]);
  });
});
