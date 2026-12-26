/**
 * The `plexus` command: the image verbs over the library, and `plexus mcp`.
 * Every result is JSON on stdout, but for a tool's answer, which is its text;
 * a refusal is `{"ok":false,...}` there too, with exit status 1, and a command
 * line it cannot read exits with 2.
 */
import path from "node:path";
import { callFailed } from "./answers/index.js";
import { PlexusError } from "./errors.js";
import { callListedTool } from "./forward/index.js";
import { isRecord } from "./json.js";
import { Images } from "./images/index.js";
import type { InternalImagesOptions } from "./images/context.js";
import { earlierScopeOfProject, scopeOfProject } from "./images/names.js";
import { processFailuresText } from "./images/processFailures.js";
import { imageCallTool } from "./mcp/imageCall.js";
import { imageTools, runPlexusMcpServer, type ImagesApi, type PlexusMcpServerOptions } from "./mcp/server.js";
import { tracesExport } from "./telemetry/sdk.js";
import type { Display, Endpoint, ImageInfo, ImageToolResult, StartOptions } from "./types.js";
import { plexusVersion } from "./version.js";

interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  /** All of stdin, read when an argument is `-`. */
  stdin(): Promise<string>;
  env: NodeJS.ProcessEnv;
  /** Aborted when the process is asked to end: `plexus mcp` then closes, and stops what it launched. */
  closing?: AbortSignal;
}

/** What the command reaches of `Images`: what the MCP server does, the logs, and where a call goes. */
export type CliImages = ImagesApi & Pick<Images, "logs" | "endpoint">;

export interface CliDependencies {
  images(options: InternalImagesOptions): CliImages;
  callTool(endpoint: Endpoint, tool: string, args: Record<string, unknown>): Promise<ImageToolResult>;
  /**
   * `telemetry` says the images are enrolled in OpenTelemetry, and
   * `endpointNamed` whether the environment sends traces to an OTLP endpoint
   * it names, as `tracesExport` reads it for PLexus's own SDK.
   */
  serveMcp(options: PlexusMcpServerOptions, closing?: AbortSignal): Promise<void>;
}

const defaultDependencies: CliDependencies = {
  images: (options) => new Images(options),
  callTool: callListedTool,
  serveMcp: (options, closing) => runPlexusMcpServer(options, closing === undefined ? {} : { closing }),
};

type Verb = "templates" | "create" | "start" | "stop" | "delete" | "list" | "logs" | "call";

interface CommandSpec {
  usage: string;
  summary: string;
  values: string[];
  flags: string[];
  positionals: { min: number; max: number };
}

const globalUsage = "[--home <dir>] [--scope <prefix> | --project <dir> | --project-env <name>] [--telemetry]";

const imageCommands: Record<Verb, CommandSpec> = {
  templates: {
    usage: "plexus image templates",
    summary: "List the templates an image can be created from.",
    values: [],
    flags: [],
    positionals: { min: 0, max: 0 },
  },
  create: {
    usage: "plexus image create <name> [--template <t> [--category <c>] [--fresh] | --from <image>] [--script <file> [--every-start]] [--disposable]",
    summary:
      "Create an image with MCP in it, not started, from the current stable Pharo unless a template is named; a Pharo or Moose version such as 14 names its template. --from copies another image instead: its .image file, the directory holding it, such as a Pharo Launcher image's, or the name of an image of this scope; the copy keeps an MCP that image has, and gets the pinned one otherwise, and the image copied is only read. A script is filed in instead of loading the pinned MCP; --every-start files it in at every start too. A disposable image is deleted by every stop, which refuses --save. --fresh builds from the template's archive as it is now rather than copying the image kept from an earlier build, as a development template does whenever its archive changed.",
    values: ["template", "category", "from", "script"],
    flags: ["every-start", "disposable", "fresh"],
    positionals: { min: 1, max: 1 },
  },
  start: {
    usage: "plexus image start <name> [--display interactive] [--timeout <seconds>]",
    summary: "Start an image and wait until its MCP server answers, 300 seconds at most unless --timeout says. An image a VM already runs is left as it is, and answered with alreadyRunning.",
    values: ["display", "timeout"],
    flags: [],
    positionals: { min: 1, max: 1 },
  },
  stop: {
    usage: "plexus image stop <name> [--save]",
    summary:
      "Stop the image without saving: it is asked to quit through its own evaluate tool, and every VM still running it a few seconds later is killed. With --save, the image saves itself and quits instead, through the same tool; one that does not in time is left running, and one that lists no evaluate tool cannot save.",
    values: [],
    flags: ["save"],
    positionals: { min: 1, max: 1 },
  },
  delete: {
    usage: "plexus image delete <name>",
    summary: "Delete the image's directory. Refused while it runs.",
    values: [],
    flags: [],
    positionals: { min: 1, max: 1 },
  },
  list: {
    usage: "plexus image list [<name>]",
    summary: "List the images and whether each runs, or only the one named.",
    values: [],
    flags: [],
    positionals: { min: 0, max: 1 },
  },
  logs: {
    usage: "plexus image logs [<name>] [--from <time>] [--to <time>]",
    summary:
      "Say what the images logged, or only the one named: the last entries of each one's debug log, and the end of what the VM of each of its starts printed. --from and --to, each an ISO date and time, keep what was logged between them.",
    values: ["from", "to"],
    flags: [],
    positionals: { min: 0, max: 1 },
  },
  call: {
    usage: "plexus image call <name> <tool> [<arguments>]",
    summary:
      "Call a tool of a running image and print the text of its answer, exiting 1 when the tool failed. The arguments are a JSON object, as in plexus image call dev evaluate '{\"code\": \"6 * 7\"}', or - to read it from stdin. The tool tool_search finds the others, and tool_get says what arguments one takes.",
    values: [],
    flags: [],
    positionals: { min: 2, max: 3 },
  },
};

const mcpCommand: CommandSpec = {
  usage: "plexus mcp",
  summary:
    "Serve the image tools and the running images' own tools over stdio, in the scope given at launch. A host passes --project <its project directory>, or --project-env <the variable that holds it>. Given neither, nor a scope, the server learns the project from the host: its roots, else the first call's project argument.",
  values: [],
  flags: [],
  positionals: { min: 0, max: 0 },
};

class UsageError extends Error {
  constructor(
    message: string,
    readonly usage: string,
  ) {
    super(message);
  }
}

interface Parsed {
  positionals: string[];
  values: Map<string, string>;
  flags: Set<string>;
  help: boolean;
}

function parse(args: readonly string[], spec: CommandSpec): Parsed {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positionals: string[] = [];
  let help = false;
  const allowedValues = new Set(["home", "scope", "project", "project-env", ...spec.values]);
  const allowedFlags = new Set(["telemetry", ...spec.flags]);

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (!arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new UsageError(`Unknown option ${arg}`, spec.usage);
    }
    const [option, inline] = splitOption(arg.slice(2));
    if (allowedFlags.has(option)) {
      if (inline !== undefined) {
        throw new UsageError(`--${option} takes no value`, spec.usage);
      }
      flags.add(option);
    } else if (allowedValues.has(option)) {
      const value = inline ?? args[++index];
      if (value === undefined || (inline === undefined && value.startsWith("--"))) {
        throw new UsageError(`--${option} needs a value`, spec.usage);
      }
      values.set(option, value);
    } else {
      throw new UsageError(`Unknown option --${option}`, spec.usage);
    }
  }

  if (!help) {
    if (positionals.length < spec.positionals.min) {
      throw new UsageError(`Missing the ${positionals.length === 0 ? "image" : "tool"} name`, spec.usage);
    }
    if (positionals.length > spec.positionals.max) {
      throw new UsageError(`Unexpected argument ${positionals[spec.positionals.max]}`, spec.usage);
    }
  }
  return { positionals, values, flags, help };
}

function splitOption(option: string): [string, string | undefined] {
  const equals = option.indexOf("=");
  return equals < 0 ? [option, undefined] : [option.slice(0, equals), option.slice(equals + 1)];
}

/** Whether `PLEXUS_TELEMETRY` asks for telemetry: `1` or `true`, in any case. */
function plexusTelemetry(env: NodeJS.ProcessEnv): boolean {
  return /^(1|true)$/i.test(env.PLEXUS_TELEMETRY?.trim() ?? "");
}

function imagesOptions(
  parsed: Parsed,
  env: NodeJS.ProcessEnv,
  usage: string,
  host: HostToAsk = "none",
): InternalImagesOptions {
  if (parsed.values.get("home")?.trim() === "") {
    throw new UsageError("--home needs a directory", usage);
  }
  const home = parsed.values.get("home") ?? env.PLEXUS_HOME;
  const given = projectGiven(parsed, env, usage, host);
  const named = parsed.values.get("scope") ?? env.PLEXUS_SCOPE;
  const project = named === undefined ? given?.() : undefined;
  const scope = named ?? (project === undefined ? undefined : scopeOfProject(project));
  return {
    ...(home ? { home } : {}),
    // An empty scope goes on to be refused: dropped, it would mean none, and
    // none reaches every image in the store.
    ...(scope === undefined ? {} : { scope }),
    // A project still reaches the images it made under its folder's name.
    ...(project === undefined ? {} : { earlierScope: earlierScopeOfProject(project) }),
    ...(parsed.flags.has("telemetry") || plexusTelemetry(env) ? { telemetry: true } : {}),
  };
}

/**
 * Whether a command has a host to ask for the project: `plexus mcp` has, and
 * learns the project from it when the command line gives none.
 */
type HostToAsk = "host" | "none";

/**
 * How the command line gives the project directory, read only when the scope
 * is taken from it: as --project, or as the environment variable --project-env
 * names, which a host sets in the server's environment. A command with a host
 * to ask takes a variable the host left unset or empty as no project given,
 * since that host does not name the project this way.
 */
function projectGiven(
  parsed: Parsed,
  env: NodeJS.ProcessEnv,
  usage: string,
  host: HostToAsk = "none",
): (() => string) | undefined {
  const project = parsed.values.get("project");
  const variable = parsed.values.get("project-env");
  if (project !== undefined && variable !== undefined) {
    throw new UsageError("--project and --project-env both give the project: give one", usage);
  }
  if (project !== undefined) {
    return () => projectDirectory(project, usage);
  }
  if (variable !== undefined) {
    if (host === "host" && variableNamesNoProject(variable, env)) {
      return undefined;
    }
    return () => projectInEnvironment(variable, env, usage);
  }
  return undefined;
}

/** Whether the variable --project-env names is a name the host left unset or empty. */
function variableNamesNoProject(variable: string, env: NodeJS.ProcessEnv): boolean {
  if (variable.trim() === "" || /[/\\]/.test(variable)) {
    return false;
  }
  const project = env[variable];
  return typeof project !== "string" || project.trim() === "";
}

/**
 * The project directory whose checkout an image created for it attaches, as
 * an absolute path. None when none is given, or when the one given is
 * refused: where the scope is given another way, nothing refused it before.
 */
function projectToAttach(project: (() => string) | undefined): string | undefined {
  try {
    return project === undefined ? undefined : path.resolve(project());
  } catch {
    return undefined;
  }
}

const unexpanded = /\$\{[^}]*\}/;

/**
 * The project directory a scope is taken from. A host that does not expand a
 * variable in a server's arguments passes it as written, and an empty value
 * would mean the working directory: either would give every project one
 * scope.
 */
function projectDirectory(project: string, usage: string): string {
  if (project.trim() === "") {
    throw new UsageError("--project needs a directory", usage);
  }
  if (unexpanded.test(project)) {
    throw new UsageError(`--project ${project} is a variable the host did not expand: pass the project's directory`, usage);
  }
  return project;
}


/**
 * The project directory in the variable --project-env names, refused for the
 * same reasons as --project's. A host that expanded the name it was given
 * passes the directory itself, which --project takes.
 */
function projectInEnvironment(variable: string, env: NodeJS.ProcessEnv, usage: string): string {
  if (variable.trim() === "") {
    throw new UsageError("--project-env needs a variable's name", usage);
  }
  if (/[/\\]/.test(variable)) {
    throw new UsageError(`--project-env ${variable} is a directory, not a variable's name: pass it with --project`, usage);
  }
  // process.env answers Object.prototype's names too, with no string.
  const project = env[variable];
  if (typeof project !== "string") {
    throw new UsageError(`--project-env ${variable} names a variable the host did not set: pass the one that holds the project's directory`, usage);
  }
  if (project.trim() === "") {
    throw new UsageError(`--project-env ${variable} is empty: the host gave no project directory`, usage);
  }
  if (unexpanded.test(project)) {
    throw new UsageError(`--project-env ${variable} holds ${project}, a variable the host did not expand`, usage);
  }
  return project;
}

/**
 * The display a start uses when it names none: `PLEXUS_DISPLAY`, in any case,
 * or none, which is headless. A value it does not know is refused rather than
 * taken as headless.
 */
function displayDefault(env: NodeJS.ProcessEnv, usage: string): Display | undefined {
  const value = env.PLEXUS_DISPLAY?.trim().toLowerCase();
  if (value === undefined || value === "") {
    return undefined;
  }
  if (value !== "headless" && value !== "interactive") {
    throw new UsageError(`PLEXUS_DISPLAY is headless or interactive, not ${String(env.PLEXUS_DISPLAY)}`, usage);
  }
  return value;
}

function startOptions(parsed: Parsed, env: NodeJS.ProcessEnv, usage: string): StartOptions {
  const given = parsed.values.get("display");
  if (given !== undefined && given !== "headless" && given !== "interactive") {
    throw new UsageError("--display is headless or interactive", usage);
  }
  const display = given ?? displayDefault(env, usage);
  const timeout = parsed.values.get("timeout");
  const seconds = timeout === undefined ? undefined : Number(timeout);
  if (seconds !== undefined && !(Number.isFinite(seconds) && seconds > 0)) {
    throw new UsageError("--timeout is a number of seconds", usage);
  }
  return {
    ...(display === undefined ? {} : { display }),
    ...(seconds === undefined ? {} : { timeoutMs: Math.round(seconds * 1000) }),
  };
}

/** The arguments a call gives its tool, none being an empty object. */
function toolArguments(text: string | undefined, usage: string): Record<string, unknown> {
  if (text === undefined) {
    return {};
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new UsageError(`The arguments are not JSON: ${(error as Error).message}`, usage);
  }
  if (!isRecord(value)) {
    throw new UsageError("The arguments are a JSON object, with a key for each", usage);
  }
  return value;
}

/** A row of `image list`: its sessions' calls, up to some hundreds, are the library's to say. */
function withoutCalls(row: ImageInfo): ImageInfo {
  return row.sessions === undefined
    ? row
    : { ...row, sessions: row.sessions.map((session) => ({ ...session, calls: undefined })) };
}

/** What a tool answered, as text: its text as it is, and what is no text, such as a picture, as JSON. */
function answerText(result: ImageToolResult): string {
  return result.content.map((item) => (typeof item.text === "string" ? item.text : JSON.stringify(item))).join("\n");
}

function help(): string {
  return [
    "Usage:",
    ...Object.values(imageCommands).map((spec) => `  ${spec.usage}`),
    `  ${mcpCommand.usage}`,
    "  plexus --version",
    "",
    `Every command takes ${globalUsage}.`,
    "  --home       where images, VMs and templates live (PLEXUS_HOME; ~/.plexus)",
    "  --scope      a name prefix, without dashes: image dev is the directory <scope>-dev (PLEXUS_SCOPE).",
    "               Without one, an image is named by its directory and every image is reached",
    "  --project    the scope is this directory's name, unless --scope or PLEXUS_SCOPE gives one",
    "  --project-env",
    "               the same, with the directory this environment variable holds",
    "  --telemetry  enroll images in OpenTelemetry: a create loads MCP's Telemetry group, and a",
    "               start switches the image's server to it, configured by the OTEL_* environment",
    "               (PLEXUS_TELEMETRY=1). The settings file ~/.config/plexus/otel.env, when it",
    "               gives any, replaces every OTEL_* variable inherited, and turns this on unless",
    "               PLEXUS_TELEMETRY is set",
    "",
    "PLEXUS_DISPLAY=interactive opens the window of an image a start names no display for: image start,",
    "and mcp's image_start and image_create.",
    "",
    "Results are JSON on stdout, exit 0, but for call, which prints the text a tool answered. A refusal is {\"ok\":false,\"code\":...,\"error\":...} and exits 1.",
    "A command line that cannot be read is said on stderr, and exits 2.",
  ].join("\n");
}

function commandHelp(spec: CommandSpec): string {
  return [`Usage: ${spec.usage} ${globalUsage}`, "", spec.summary].join("\n");
}

export async function runCli(
  argv: readonly string[],
  io: CliIo,
  dependencies: CliDependencies = defaultDependencies,
): Promise<number> {
  const print = (value: unknown) => io.stdout(`${JSON.stringify(value, null, 2)}\n`);
  try {
    const [noun, verb, ...rest] = argv;
    if (noun === undefined || noun === "--help" || noun === "-h") {
      (noun === undefined ? io.stderr : io.stdout)(`${help()}\n`);
      return noun === undefined ? 2 : 0;
    }
    if (noun === "--version") {
      io.stdout(`${plexusVersion}\n`);
      return 0;
    }

    if (noun === "mcp") {
      const parsed = parse(argv.slice(1), mcpCommand);
      if (parsed.help) {
        io.stdout(`${commandHelp(mcpCommand)}\n`);
        return 0;
      }
      const options = imagesOptions(parsed, io.env, mcpCommand.usage, "host");
      const { scope, earlierScope, ...everyScope } = options;
      const project = projectToAttach(projectGiven(parsed, io.env, mcpCommand.usage, "host"));
      const display = displayDefault(io.env, mcpCommand.usage);
      // Given no scope, the server learns its project, and so its images,
      // from the host.
      await dependencies.serveMcp({
        ...(scope === undefined ? {} : { images: dependencies.images(options) }),
        ...(scope === undefined ? {} : { scope }),
        ...(earlierScope === undefined ? {} : { earlierScope }),
        ...(project === undefined ? {} : { project }),
        ...(display === undefined ? {} : { display }),
        imagesIn: (other, earlier) =>
          dependencies.images(
            other === undefined
              ? everyScope
              : { ...everyScope, scope: other, ...(earlier === undefined ? {} : { earlierScope: earlier }) },
          ),
        telemetry: options.telemetry === true,
        endpointNamed: tracesExport(io.env) !== undefined,
      }, io.closing);
      return 0;
    }

    // A refusal names the MCP tool that resolves it, which is a command here.
    if ([...imageTools, imageCallTool].some((tool) => tool.name === noun)) {
      const command = noun.slice("image_".length) as Verb;
      throw new UsageError(`${noun} is plexus image ${command} here.`, imageCommands[command].usage);
    }
    if (noun !== "image") {
      throw new UsageError(`Unknown command ${noun}`, help());
    }
    if (verb === undefined || verb === "--help" || verb === "-h") {
      (verb === undefined ? io.stderr : io.stdout)(`${help()}\n`);
      return verb === undefined ? 2 : 0;
    }
    if (!Object.hasOwn(imageCommands, verb)) {
      throw new UsageError(`Unknown image command ${verb}`, help());
    }
    const spec = imageCommands[verb as Verb];
    const parsed = parse(rest, spec);
    if (parsed.help) {
      io.stdout(`${commandHelp(spec)}\n`);
      return 0;
    }

    if (parsed.flags.has("every-start") && !parsed.values.has("script")) {
      throw new UsageError("--every-start needs --script", spec.usage);
    }
    const images = dependencies.images(imagesOptions(parsed, io.env, spec.usage));
    const [name] = parsed.positionals;
    switch (verb as Verb) {
      case "templates":
        print(await images.templates());
        break;
      case "create": {
        const template = parsed.values.get("template");
        const category = parsed.values.get("category");
        const from = parsed.values.get("from");
        const script = parsed.values.get("script");
        print(
          await images.create(name, {
            ...(template === undefined ? {} : { template }),
            ...(category === undefined ? {} : { category }),
            ...(from === undefined ? {} : { from }),
            ...(script === undefined ? {} : { script }),
            ...(parsed.flags.has("every-start") ? { everyStart: true } : {}),
            ...(parsed.flags.has("disposable") ? { disposable: true } : {}),
            ...(parsed.flags.has("fresh") ? { fresh: true } : {}),
          }),
        );
        break;
      }
      case "start":
        print(await images.start(name, startOptions(parsed, io.env, spec.usage)));
        break;
      case "stop":
        print(await images.stop(name, parsed.flags.has("save") ? { save: true } : {}));
        break;
      case "delete":
        print(await images.delete(name));
        break;
      case "list":
        print((await images.list(name)).map(withoutCalls));
        break;
      case "logs": {
        const from = parsed.values.get("from");
        const to = parsed.values.get("to");
        print(await images.logs(name, { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) }));
        break;
      }
      case "call": {
        const [, tool, given] = parsed.positionals;
        const args = toolArguments(given === "-" ? await io.stdin() : given, spec.usage);
        const endpoint = await images.endpoint(name);
        const sent = images.callSent(name);
        const failed = () => {
          const failures = images.processFailures?.(name);
          return failures === undefined ? [] : [processFailuresText(name, failures)];
        };
        const result = await dependencies.callTool(endpoint, tool, args).catch(async (error: unknown) => {
          const failure = await callFailed(
            name,
            tool,
            error,
            async () => (await images.list(name))[0],
            undefined,
            () => images.imageEnd(name, sent),
          );
          throw failure === undefined
            ? error
            : new Error(
                [
                  failure.summary,
                  ...failure.warnings,
                  ...(failure.groups ?? []).flatMap((group) => [`${group.label}:`, ...group.lines.map((line) => `  ${line}`)]),
                  ...failed(),
                ].join("\n"),
              );
        });
        io.stdout(`${[answerText(result), ...failed()].join("\n")}\n`);
        return result.isError === true ? 1 : 0;
      }
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`plexus: ${error.message}\n\n${error.usage}\n`);
      return 2;
    }
    print(
      error instanceof PlexusError
        ? {
            ok: false,
            code: error.code,
            error: error.message,
            ...(error.details ? { details: error.details } : {}),
          }
        : { ok: false, error: error instanceof Error ? error.message : String(error) },
    );
    return 1;
  }
}
