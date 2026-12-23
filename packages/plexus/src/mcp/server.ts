/**
 * `plexus mcp`: the image tools, and the tools of the images running in
 * scope, each forwarded to the image it names. A request's work runs in the
 * trace context its `_meta` carries, so what it forwards continues the host's
 * trace.
 */
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  inputRequired,
  inputResponse,
  Server,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type ServerContext,
  type Tool,
} from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { context, SpanKind } from "@opentelemetry/api";
import * as answers from "../answers/index.js";
import { PlexusError } from "../errors.js";
import { callTool, listTools } from "../forward/index.js";
import { type ClientIdentity, clientIdentity, isForwardError } from "../forward/jsonRpc.js";
import { type Listening, listenForToolChanges } from "../forward/listen.js";
import { endpointOf } from "../images/endpoint.js";
import type { Images } from "../images/index.js";
import type { Answering } from "../images/list.js";
import type { LoggedError } from "../images/logs.js";
import { checkScope, earlierScopeOfProject, scopeOfDisk, scopeOfProject, scopesNamed } from "../images/names.js";
import { isPidAlive } from "../images/store.js";
import { realPath } from "../launcher/files.js";
import { type KillGrace, killTreeNow } from "../launcher/kill.js";
import {
  answeredCode,
  argumentAttributes,
  clientAttributes,
  contentAttributes,
  contextFromMeta,
  failed,
  identifierOrOther,
  inSpan,
  serverFailedWith,
  withSession,
  withTraceContext,
} from "../telemetry/trace.js";
import type { Display, Endpoint, ImageCall, ImageInfo, ImageMcp, ImageTelemetry } from "../types.js";
import type { CallEnd, SessionUse } from "../images/sessions.js";
import { plexusVersion } from "../version.js";
import { checkoutHolding } from "./checkout.js";
import { calledSessionId, SessionUses, type SessionCall } from "./hostSession.js";
import { imageCallBesideTools, imageCallTool, ToolChangeSubscriptions } from "./imageCall.js";
import type { refusalCodes } from "./refusalCodes.js";
import { definedDifferently, sharedTool } from "./sharedTools.js";

/**
 * What the server asks of `Images`. The methods it alone uses are internal,
 * and the build leaves them out of `Images`' published type, so they are
 * written out here rather than picked: a published declaration that picks one
 * does not compile. `new Images()` serving as one keeps them compatible. They
 * are properties, not methods, whose parameters TypeScript would check
 * loosely.
 */
export type ImagesApi = Pick<Images, "templates" | "list" | "create" | "start" | "stop" | "delete"> & {
  answering: (name?: string) => Answering | undefined;
  loggedError: (name: string, from: number) => LoggedError | undefined;
  used: (name: string, use: SessionUse, call?: ImageCall) => void;
  callEnded: (name: string, id: string, call: ImageCall, end: CallEnd) => void;
  useEnded: (name: string, id: string) => void;
};

/** What a forwarded call carries beside its arguments. */
export interface ForwardOptions {
  /** The schema the image listed for the tool, which sets how long the call waits. */
  inputSchema?: Tool["inputSchema"];
  /** Aborted when the host cancels the call. */
  signal?: AbortSignal;
  /** The host the server serves, named to the image in PLexus's place. */
  client?: ClientIdentity;
}

export interface PlexusMcpServerOptions {
  /**
   * The images the server serves. Absent, the server learns its project from
   * the host on the first call: the host's roots, else the call's `project`
   * argument. Its images are then those of the project's scope.
   */
  images?: ImagesApi;
  /** The environment a host may name its session in: the process's, by default. */
  env?: NodeJS.ProcessEnv;
  /** The scope `images` is in; none when they are every image of the store. */
  scope?: string;
  /** The scope `scope` replaced, whose images `images` reaches too: its project's folder name alone. */
  earlierScope?: string;
  /**
   * The images of another scope, and of the scope it replaced when given
   * one, or, given none, of every scope, each named by its directory:
   * `image_list` with `all` and `image_delete` with a `scope` reach them.
   */
  imagesIn(scope: string | undefined, earlierScope?: string): ImagesApi;
  /**
   * The images are enrolled in OpenTelemetry, as the `telemetry` option of
   * `Images` asks: the image tools then say whether an image records its
   * calls, and why not.
   */
  telemetry?: boolean;
  /**
   * Whether the OTEL_* settings the images start with send traces to an OTLP
   * endpoint they name. When they do not, the image tools say that what an
   * image records is sent nowhere.
   */
  endpointNamed?: boolean;
  /**
   * The project directory the host gave. An image created for it, once
   * started, has the git checkout holding the directory attached, so that what
   * it exports reaches the project.
   */
  project?: string;
  /**
   * The display a start uses when the call names none, as `PLEXUS_DISPLAY`
   * gives it; headless when absent.
   */
  display?: Display;
  /** The clock a working session's idle time is kept by. */
  now?: () => number;
  listTools?: (endpoint: Endpoint, options?: { client?: ClientIdentity }) => Promise<Tool[]>;
  /**
   * Opens a stream to an image that calls `toolsChanged` when its tools
   * change: `listenForToolChanges` unless given.
   */
  listen?: (endpoint: Endpoint, toolsChanged: () => void, options: { client?: ClientIdentity }) => Listening;
  callTool?: (
    endpoint: Endpoint,
    name: string,
    args: Record<string, unknown>,
    options: ForwardOptions,
  ) => Promise<CallToolResult>;
}

/**
 * What a host reads at session start, beside the tool names, before it defers
 * the rest: it decides whether these tools are searched for at all. Codex
 * shows its agent the first line alone, 250 characters of it at most, so that
 * line says what the tools do and when to use them. It names only PLexus's
 * own tools, since an image's come from the MCP it holds.
 */
const serverInstructions = `Live Pharo images: create and run them, and read, change, evaluate, test and critique code in them. Search these tools for any Pharo, Smalltalk, Tonel or .st work.

Write Pharo code in an image, not in .st files: compile, test and critique it
there, then export it. Call image_list first: it says which images this
project has and which run. image_start starts one; image_create makes one and
starts it. A running image lists its tools here; when tool_search is among
them, it finds the rest.

An image takes one writer. image_list marks session=this an image this session
or its subagents used, and session=another one that another live session uses.
A running image you did not create or start may be another's, or the user's: do
not call, stop or delete it unless the user says so. image_create one for each
new subject or parallel agent, named like a branch (pretty-print-formatter, not
p15), and name the image in every call to its tools. A checkout takes one
writer too: when another agent, or an image the user works in, writes the same
one, work in a worktree of it.

Stop an image you started once its work pauses: a running image holds its
memory. image_stop stops it without saving; save: true keeps what it holds.
A stopped image holds its disk until it is deleted: keep it a while after its
subject is done, and when image_list shows images unused for some time,
propose to the user which to delete.

An image made only to run a check that will hold no work to keep, such as a
probe or code run on another Pharo version, is created with disposable: true:
a stop deletes it, so stop it as soon as the check is done.`;

const nameProperty = { type: "string", description: "The image's name." } as const;

const newNameProperty = {
  type: "string",
  description: "A new image's name, like a branch's: letters, digits, dots, dashes and underscores.",
} as const;

const namesProperty = {
  type: ["string", "array"],
  items: { type: "string" },
  description: "The image's name, or several.",
} as const;

/** The project a call names while the server does not know it. */
const projectProperty = {
  type: "string",
  description: "The absolute path of the directory you work in, which this server needs until it knows it.",
} as const;

/** The image tools, each requiring the project. */
function askingForProject(tools: Tool[]): Tool[] {
  return tools.map((tool) => ({
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: { ...tool.inputSchema.properties, project: projectProperty },
      required: [...(tool.inputSchema.required ?? []), "project"],
    },
  }));
}

function schema(
  properties: Record<string, object>,
  required: string[] = [],
): Tool["inputSchema"] {
  // The property literals are JSON, which their `as const` types do not say.
  const json = properties as NonNullable<Tool["inputSchema"]["properties"]>;
  return { type: "object", properties: json, required, additionalProperties: false };
}

/** A tool that changes nothing. */
const readOnly = { readOnlyHint: true };

/** A tool that changes nothing that exists: it only adds. */
const additive = { destructiveHint: false };

/** A tool that may lose what an image holds. */
const destructive = { destructiveHint: true };

/** The display argument of a tool that starts an image, saying what its absence means. */
function displayProperty(fallback: Display) {
  return {
    type: "string",
    enum: ["headless", "interactive"],
    description:
      fallback === "headless"
        ? "headless unless interactive is asked for: interactive opens the image's window."
        : "interactive, its window open, unless headless is asked for.",
  };
}

/** The image tools, their display argument saying what its absence means. */
function imageToolsStarting(fallback: Display): Tool[] {
  return fallback === "headless"
    ? imageTools
    : imageTools.map((tool) =>
        tool.inputSchema.properties?.display === undefined
          ? tool
          : {
              ...tool,
              inputSchema: {
                ...tool.inputSchema,
                properties: { ...tool.inputSchema.properties, display: displayProperty(fallback) },
              },
            },
      );
}

export const imageTools: Tool[] = [
  {
    name: "image_templates",
    title: "List Image Templates",
    annotations: readOnly,
    description:
      "List the templates an image can be created from, by category. A template in several categories is taken from Official, else Deprecated distributions, and otherwise needs its category in image_create.",
    inputSchema: schema({}),
  },
  {
    name: "image_create",
    title: "Create Image",
    annotations: additive,
    description:
      "Create an image from a template, or as a copy of another image, with MCP loaded and saved in it, and start it unless start is false; its tools are then listed here.",
    inputSchema: schema(
      {
        image: newNameProperty,
        template: {
          type: "string",
          description: "The template's name, as image_templates lists it; the current stable Pharo when absent.",
        },
        from: {
          type: "string",
          description:
            "An image to copy instead of a template, such as one the user made with Pharo Launcher: its .image file or the directory holding it, or the name of an image of this project. The copy keeps an MCP the image has, and its Iceberg repositories; the image copied is only read.",
        },
        category: {
          type: "string",
          description: "The template's category, needed when its name is ambiguous.",
        },
        start: {
          type: "boolean",
          description: "false to leave the image stopped; true or absent starts it.",
        },
        disposable: {
          type: "boolean",
          description: "true for an image that will hold no work to keep: every stop deletes it.",
        },
        fresh: {
          type: "boolean",
          description:
            "true to build from the template's archive as it is now, which takes minutes, rather than copy the image kept from an earlier build; a development template does so whenever its archive changed.",
        },
        display: displayProperty("headless"),
      },
      ["image"],
    ),
  },
  {
    name: "image_start",
    title: "Start Image",
    annotations: additive,
    description:
      "Start an image and wait until its MCP server answers; its tools are then listed here. An image already running is left as it is.",
    inputSchema: schema(
      {
        image: nameProperty,
        display: displayProperty("headless"),
      },
      ["image"],
    ),
  },
  {
    name: "image_stop",
    title: "Stop Images",
    annotations: destructive,
    description:
      "Stop an image, or several, without saving: it starts again as it was last saved. With save: true, it saves itself first, keeping its changes. The image's save tool saves it without stopping it. A disposable image is deleted instead, and takes no save.",
    inputSchema: schema(
      {
        image: namesProperty,
        save: {
          type: "boolean",
          description: "true to have the image save itself and quit; false or absent stops it without saving.",
        },
      },
      ["image"],
    ),
  },
  {
    name: "image_delete",
    title: "Delete Images",
    annotations: destructive,
    description:
      "Delete an image and its directory, or several, for good: what it holds that is not exported or pushed is lost. It refuses a running image unless stop is true, which stops it without saving first.",
    inputSchema: schema(
      {
        image: namesProperty,
        stop: {
          type: "boolean",
          description: "true to stop a running image without saving before deleting it; false or absent refuses it.",
        },
        scope: {
          type: "string",
          description: "Another project's scope, as image_list with all says it, to delete an image of that scope.",
        },
      },
      ["image"],
    ),
  },
  {
    name: "image_list",
    title: "List Images",
    annotations: readOnly,
    description:
      "List the images: whether each runs and takes calls, its Pharo version, and, for a stopped one, the day it was last used and the size of its image file. Name one to see only that one, with its template and path.",
    inputSchema: schema({
      image: nameProperty,
      all: {
        type: "boolean",
        description: "true to list every project's images, each other project's with its scope; false or absent lists this project's.",
      },
    }),
  },
];

/** The names of the server's own tools, `image_call` included, which only some hosts are listed. */
const ownToolNames = new Set([...imageTools, imageCallTool].map((tool) => tool.name));

/** The input schemas each image listed, by image, then by tool. */
type ListedSchemas = Map<string, Map<string, Tool["inputSchema"]>>;

/**
 * Why this server answered a call with an error of its own, before any image
 * saw the call: a refusal of its arguments, of the image it names or of the
 * images it could go to, or the failure of one of its own tools, by its
 * PlexusError code, or `_OTHER` for any other error.
 */
type RefusalCode = (typeof refusalCodes)[number] | "_OTHER";

/** A refusal with its code, which only the call's span records. */
class Refusal extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(message);
  }
}

/** No image a call naming none could go to lists its tool: answered as an image answers a tool it lacks, with no refusal code. */
class NoImageHasTool extends Error {}

/** A call's answer, the code of the refusal it is, when this server refused it, and the image a forwarded call went to. */
interface Answered {
  result: CallToolResult;
  refusal?: RefusalCode;
  image?: string;
  /** Whether the image the call went to records its calls, when PLexus knows. */
  imageTelemetry?: ImageTelemetry;
}

/**
 * `plexus.image.telemetry`: `on`, or why the image does not record its calls,
 * or `off` when it does not say why.
 */
function imageTelemetryValue(telemetry: ImageTelemetry): string {
  return telemetry.on ? "on" : (telemetry.reason ?? "off");
}

/** How long the first call to an image whose tools the host has not listed waits, once answered, for their listing. */
const firstListingWaitMs = 500;

/** The promise's end, or the bound's, whichever comes first. */
async function settledWithin(work: Promise<unknown>, boundMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([work.catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, boundMs)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** How long a working session lasts without a call before the next one opens another. */
export const sessionIdleMs = 30 * 60_000;

/**
 * The client a request names: in the 2026-07-28 revision, the `clientInfo`
 * of its own `_meta`; before it, the one the host named at initialize.
 */
function requestClient(server: Server, ctx: ServerContext): unknown {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  return envelope?.[CLIENT_INFO_META_KEY] ?? server.getClientVersion();
}

/**
 * What a server's own creates and starts launched: each VM by image name, as
 * soon as it is launched, the images that were disposable then, and the
 * starts still waiting for their image to answer. Once the server closes, a
 * VM launched is killed at once: no one is left to use it.
 */
export class Launches {
  readonly vms = new Map<string, readonly number[]>();
  readonly disposable = new Set<string>();
  readonly starting = new Map<string, Promise<unknown>>();
  private closed = false;

  /** `killNow` kills a VM that still runs outright, with its group, and at once. */
  constructor(readonly killNow: (pid: number) => void = killRunningNow) {}

  /** Records the VM a start just launched, or kills it once the server closed. */
  launching(image: string, pid: number, disposable: boolean): void {
    if (this.closed) {
      this.killNow(pid);
      return;
    }
    this.vms.set(image, [pid]);
    if (disposable) {
      this.disposable.add(image);
    }
  }

  /** Records the VMs that run the image once its start answered. */
  started(image: string, pids: readonly number[]): void {
    this.vms.set(image, pids);
  }

  close(): void {
    this.closed = true;
  }
}

function killRunningNow(pid: number): void {
  if (isPidAlive(pid)) {
    killTreeNow(pid);
  }
}

/** What a server serves: the images of its scope, and the project that named it, when one did. */
interface Serving {
  images: ImagesApi;
  scope?: string;
  earlierScope?: string;
  project?: string;
}

/** What a server serves, once it knows: from the start, or once it learned its project. */
type Served = { current?: Serving };

/**
 * The project of one session, of those that share a connection: what it
 * serves, and what its creates and starts launched. It is apart from the
 * others', since two projects may name an image alike.
 */
export interface SessionProject {
  served: Served;
  launches: Launches;
}

/**
 * The capabilities the client that sent a request declares: in the
 * 2026-07-28 revision, its own `_meta`'s; before it, those it declared at
 * initialize.
 */
function requestCapabilities(server: Server, ctx: ServerContext): ClientCapabilities | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  return (envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined) ?? server.getClientCapabilities();
}

/**
 * The project directory a `project` argument or a root names: an absolute
 * path to a directory, or a file URI of one. Otherwise, why it is refused.
 */
function projectDirectoryNamed(given: unknown): { directory: string } | { refusal: string } {
  if (typeof given !== "string" || given.trim() === "") {
    return { refusal: answers.texts.projectNeeded() };
  }
  let directory = given.trim();
  if (/^file:/i.test(directory)) {
    try {
      directory = fileURLToPath(directory);
    } catch {
      return { refusal: answers.texts.projectNotAbsolute(given) };
    }
  }
  if (!path.isAbsolute(directory)) {
    return { refusal: answers.texts.projectNotAbsolute(given) };
  }
  try {
    if (!fs.statSync(directory).isDirectory()) {
      return { refusal: answers.texts.projectNotDirectory(given) };
    }
  } catch {
    return { refusal: answers.texts.projectNotDirectory(given) };
  }
  return { directory: path.resolve(directory) };
}

/** The host the latest request named: images are told it in PLexus's place. */
interface Host {
  current?: ClientIdentity;
}

/** What a request to an image carries to name the host, once one is known. */
function forHost(host: Host): { client?: ClientIdentity } {
  return host.current === undefined ? {} : { client: host.current };
}

/** How a server asks an image for its tools. */
type ListToolsOf = (endpoint: Endpoint, listing?: { client?: ClientIdentity }) => Promise<Tool[]>;

/**
 * What the images listed: from the host's last tools/list, so that a call
 * waits as long as the schema the image listed for its tool allows, or
 * fetched beside a call to an image the host has not listed.
 */
class Listings {
  schemas: ListedSchemas = new Map();
  // The listings forwarded calls are fetching, by image.
  private readonly fetching = new Map<string, Promise<void>>();

  constructor(
    private readonly listToolsOf: ListToolsOf,
    private readonly host: Host,
  ) {}

  /**
   * The names of the tools the image lists: the host's last listing of it,
   * else one fetched now, waited for as briefly as a first call waits; none
   * when it does not come.
   */
  async toolsOf(image: Reachable): Promise<ReadonlySet<string> | undefined> {
    const listing = this.learn(image.name, image.endpoint);
    if (listing !== undefined) {
      await settledWithin(listing, firstListingWaitMs);
    }
    const tools = this.schemas.get(image.name);
    return tools === undefined ? undefined : new Set(tools.keys());
  }

  /**
   * Fetches the listing of an image a call goes to before the host listed
   * its tools, beside that call: the calls that follow then wait as its
   * schemas say, and the spans name the arguments its tools declare. Answers
   * the fetch, or nothing when the listing is known.
   */
  learn(image: string, endpoint: Endpoint): Promise<void> | undefined {
    if (this.schemas.has(image)) {
      return undefined;
    }
    let fetching = this.fetching.get(image);
    if (fetching === undefined) {
      fetching = this.listToolsOf(endpoint, forHost(this.host))
        .then((tools) => {
          if (!this.schemas.has(image)) {
            this.schemas.set(image, new Map(tools.map((tool) => [tool.name, tool.inputSchema])));
          }
        })
        .catch(() => undefined)
        .finally(() => this.fetching.delete(image));
      this.fetching.set(image, fetching);
    }
    return fetching;
  }
}

/**
 * A stream to each running image the host's listing found, which says when
 * the image's own tools change, as a load can make them.
 */
class ToolChangeStreams {
  private readonly open = new Map<string, { url: string; stream: Listening }>();
  private telling: NodeJS.Timeout | undefined;

  constructor(
    private readonly listenTo: NonNullable<PlexusMcpServerOptions["listen"]>,
    private readonly host: Host,
    private readonly listings: Listings,
    private readonly toolListChanged: () => Promise<void>,
  ) {}

  /** Listens to the image at its endpoint, unless a stream to it is open there already. */
  hear(image: string, endpoint: Endpoint): void {
    const open = this.open.get(image);
    if (open?.url === endpoint.url) {
      return;
    }
    open?.stream.close();
    const stream = this.listenTo(endpoint, () => this.imageToolsChanged(image), forHost(this.host));
    const entry = { url: endpoint.url, stream };
    this.open.set(image, entry);
    void stream.closed.then(() => {
      if (this.open.get(image) === entry) {
        this.open.delete(image);
      }
    });
  }

  /** Closes the streams to the images not in `running`, or to every image. */
  stopHearing(running?: ReadonlySet<string>): void {
    for (const [image, { stream }] of this.open) {
      if (running === undefined || !running.has(image)) {
        this.open.delete(image);
        stream.close();
      }
    }
  }

  /** Closes every stream, and tells the host of no change still to come. */
  close(): void {
    this.stopHearing();
    clearTimeout(this.telling);
  }

  /**
   * Forgets what the image listed, and tells the host its tools changed:
   * once for the changes that come within a tenth of a second, as a load
   * brings several.
   */
  private imageToolsChanged(image: string): void {
    this.listings.schemas.delete(image);
    if (this.telling !== undefined) {
      return;
    }
    this.telling = setTimeout(() => {
      this.telling = undefined;
      this.toolListChanged().catch(() => undefined);
    }, 100);
    this.telling.unref();
  }
}

/**
 * What a server knows of the images of one project, and the streams it hears
 * them on: one for all the sessions that work there, so that an image is
 * asked once, and heard once, however many they are.
 */
interface ProjectImages {
  listings: Listings;
  streams: ToolChangeStreams;
}

/** A working session, and the calls it holds. */
interface WorkingSession {
  id: string;
  calls: number;
  running: number;
  lastActive: number;
}

/**
 * The working sessions that group a host connection's calls: random, renewed
 * after sessionIdleMs without a call, and gone with the process.
 */
class WorkingSessions {
  private session: WorkingSession;

  constructor(private readonly now: () => number) {
    this.session = { id: randomUUID(), calls: 0, running: 0, lastActive: now() };
  }

  /** The session now: another one when the last call ended sessionIdleMs ago or more. */
  current(): WorkingSession {
    const at = this.now();
    if (this.session.running === 0 && at - this.session.lastActive >= sessionIdleMs) {
      this.session = { id: randomUUID(), calls: 0, running: 0, lastActive: at };
    }
    return this.session;
  }

  /** The session a call starts in, and its place there, from 1. */
  callStarted(): { session: WorkingSession; index: number } {
    const at = this.now();
    const session = this.current();
    session.calls += 1;
    session.running += 1;
    session.lastActive = at;
    return { session, index: session.calls };
  }

  callEnded(ended: WorkingSession): void {
    ended.running -= 1;
    ended.lastActive = this.now();
  }
}

/**
 * How a server given no images learns its project: from the host's roots,
 * else from the `project` a call to an image tool gives.
 */
class ProjectLearning {
  // Whether the host was asked for its roots, which it is only once: an
  // answer that fails or names no directory leaves the project to the call.
  private rootsAsked = false;
  // Whether that answer named no directory, so that the image tools declare
  // the project the calls must then give.
  private rootsGaveNone = false;

  constructor(
    readonly learning: boolean,
    private readonly served: Served,
    private readonly imagesIn: PlexusMcpServerOptions["imagesIn"],
    private readonly server: Server,
    private readonly toolListChanged: () => Promise<void>,
  ) {}

  /**
   * Whether the image tools ask for the project: while the server learns it
   * and the host declares no roots, or its roots named no directory. A host
   * whose roots answer never sees the argument.
   */
  asksForProject(ctx: ServerContext): boolean {
    return this.served.current === undefined && this.takesItFromCalls(ctx);
  }

  /** Whether the host leaves the project to its calls to say, known already or not. */
  takesItFromCalls(ctx: ServerContext): boolean {
    return this.learning && (this.rootsGaveNone || requestCapabilities(this.server, ctx)?.roots === undefined);
  }

  /**
   * While the server does not know its project, asks the host for its roots,
   * once, when it declares them and the call gives no `project`; the call
   * then comes again with the answer, whose first root that is a directory
   * becomes the project. Nothing to ask otherwise. A host of the 2025 era is
   * asked by the SDK, which answers the call with an error when the host's
   * answer fails.
   */
  askRoots(
    params: { name: string; arguments?: Record<string, unknown> },
    ctx: ServerContext,
  ): InputRequiredResult | undefined {
    if (!this.learning || this.served.current !== undefined) {
      return undefined;
    }
    if (ownToolNames.has(params.name) && params.arguments?.project !== undefined) {
      return undefined;
    }
    if (requestCapabilities(this.server, ctx)?.roots === undefined) {
      return undefined;
    }
    if (ctx.mcpReq.inputResponses === undefined) {
      if (this.rootsAsked) {
        this.noRootGiven();
        return undefined;
      }
      this.rootsAsked = true;
      return inputRequired({ inputRequests: { roots: inputRequired.listRoots() } });
    }
    const answered = inputResponse(ctx.mcpReq.inputResponses, "roots");
    if (answered.kind === "roots") {
      for (const root of answered.roots) {
        const named = projectDirectoryNamed(root.uri);
        if ("directory" in named) {
          this.serveProject(named.directory);
          return undefined;
        }
      }
    }
    this.noRootGiven();
    return undefined;
  }

  /**
   * Takes the project a call to an image tool gives while the server learns
   * its project: it becomes the project, or, once one is known, must be the
   * same. Says why it is refused, if it is.
   */
  projectGiven(given: unknown): string | undefined {
    const named = projectDirectoryNamed(given);
    if (!("directory" in named)) {
      return named.refusal;
    }
    if (this.served.current === undefined) {
      this.serveProject(named.directory);
      return undefined;
    }
    return this.serves(named.directory) ? undefined : this.anotherProject();
  }

  /**
   * The arguments an image's tool takes from a call, or why the call is
   * refused: an agent asked for its project once may go on giving it to every
   * tool. It is dropped when it names the project served, and refused when it
   * names another directory. A tool that declares a `project` of its own gets
   * it as it is.
   */
  forImageTool(
    args: Record<string, unknown>,
    inputSchema: Tool["inputSchema"] | undefined,
  ): { args: Record<string, unknown> } | { refusal: string } {
    if (!this.learning || !Object.hasOwn(args, "project") || inputSchema?.properties?.project !== undefined) {
      return { args };
    }
    const { project: given, ...rest } = args;
    const named = projectDirectoryNamed(given);
    if (!("directory" in named)) {
      return { args };
    }
    return this.serves(named.directory) ? { args: rest } : { refusal: this.anotherProject() };
  }

  /** Whether `directory`, which exists, is the project served, a link to it included. */
  private serves(directory: string): boolean {
    return realPath(this.served.current?.project as string) === realPath(directory);
  }

  private anotherProject(): string {
    return answers.texts.servesAnotherProject(this.served.current?.project as string);
  }

  /** Records that the host's roots named no directory, and tells it its tools now ask for the project. */
  private noRootGiven(): void {
    if (!this.rootsGaveNone) {
      this.rootsGaveNone = true;
      void this.toolListChanged().catch(() => undefined);
    }
  }

  /** Serves the project in `directory` from now on, and tells the host its tools may have changed. */
  private serveProject(directory: string): void {
    const scope = scopeOfProject(directory);
    const earlierScope = earlierScopeOfProject(directory);
    this.served.current = { images: this.imagesIn(scope, earlierScope), scope, earlierScope, project: directory };
    void this.toolListChanged().catch(() => undefined);
  }
}

/** What a server's handlers work with. */
interface ServerParts {
  options: PlexusMcpServerOptions;
  server: Server;
  served: Served;
  launches: Launches;
  ownTools: Tool[];
  host: Host;
  listToolsOf: ListToolsOf;
  callToolOn: NonNullable<PlexusMcpServerOptions["callTool"]>;
  /** What is known of the images of the project served, as it is now. */
  known: () => ProjectImages;
  sessions: WorkingSessions;
  project: ProjectLearning;
  uses: SessionUses;
  subscriptions: ToolChangeSubscriptions;
  /** Tells the host its tools changed. */
  toolListChanged: () => Promise<void>;
}

/**
 * A server; the images its creates and starts launch go in `launches`, and
 * what it serves, once it knows, in `served`. Those of the sessions that
 * share the connection are added to `sessionProjects`. `subscriptions` says
 * whether the host is told when the tools change.
 */
export function createPlexusMcpServer(
  options: PlexusMcpServerOptions,
  launches: Launches = new Launches(),
  served: Served = {},
  subscriptions: ToolChangeSubscriptions = new ToolChangeSubscriptions(),
  sessionProjects: SessionProject[] = [],
): Server {
  const learning = options.images === undefined;
  if (!learning) {
    served.current = {
      images: options.images as ImagesApi,
      ...(options.scope === undefined ? {} : { scope: options.scope }),
      ...(options.earlierScope === undefined ? {} : { earlierScope: options.earlierScope }),
      ...(options.project === undefined ? {} : { project: options.project }),
    };
  }
  const server = new Server(
    { name: "plexus", version: plexusVersion },
    { capabilities: { tools: { listChanged: true } }, instructions: serverInstructions },
  );
  /** Tells the host its tools changed, the trace context of the call that changed them in the notification's `_meta`. */
  const toolListChanged = (): Promise<void> => {
    const params = withTraceContext(undefined);
    return server.notification({ method: "notifications/tools/list_changed", ...(params === undefined ? {} : { params }) });
  };
  // The host, as the latest request named it. Images are told it in PLexus's
  // place, and answer as they would that host connected directly: which
  // tools an image lists depends on whether its client searches them itself.
  const host: Host = {};
  // The forwarding answers what the image sent, which is what the protocol says.
  const listToolsOf: ListToolsOf =
    options.listTools ?? ((endpoint, listing) => listTools(endpoint, listing) as Promise<Tool[]>);
  // By scope, under none until a project is known.
  const knownByScope = new Map<string | undefined, ProjectImages>();
  const knownIn = (scope: string | undefined): ProjectImages => {
    let known = knownByScope.get(scope);
    if (known === undefined) {
      const listings = new Listings(listToolsOf, host);
      const listen = options.listen ?? ((endpoint, changed, listening) => listenForToolChanges(endpoint.url, changed, listening));
      known = { listings, streams: new ToolChangeStreams(listen, host, listings, toolListChanged) };
      knownByScope.set(scope, known);
    }
    return known;
  };
  /** The parts that are one session's own. */
  const projectParts = (served: Served, launches: Launches) => ({
    served,
    launches,
    known: () => knownIn(served.current?.scope),
    project: new ProjectLearning(learning, served, options.imagesIn, server, toolListChanged),
  });
  const partsBySession = new Map<string, ServerParts>();
  /**
   * A host of the 2026-07-28 revision may share one connection between
   * sessions that work in several projects: Codex does, between the chats of
   * one process. A project learned from the calls is then the calling
   * session's, whether or not the host listens for tool changes, which it
   * may start or stop doing at any time.
   */
  const forCall = (ctx: ServerContext, meta: unknown): ServerParts => {
    const session = calledSessionId(meta);
    if (session === undefined || ctx.mcpReq.envelope === undefined || !parts.project.takesItFromCalls(ctx)) {
      return parts;
    }
    const known = partsBySession.get(session);
    if (known !== undefined) {
      return known;
    }
    const own: SessionProject = { served: {}, launches: new Launches(launches.killNow) };
    sessionProjects.push(own);
    const added = { ...parts, ...projectParts(own.served, own.launches) };
    partsBySession.set(session, added);
    return added;
  };
  const parts: ServerParts = {
    options,
    server,
    ...projectParts(served, launches),
    ownTools: imageToolsStarting(options.display ?? "headless"),
    host,
    listToolsOf,
    callToolOn: options.callTool ?? (callTool as NonNullable<PlexusMcpServerOptions["callTool"]>),
    sessions: new WorkingSessions(options.now ?? Date.now),
    uses: new SessionUses(options.env ?? process.env),
    subscriptions,
    toolListChanged,
  };

  // A listing is no call: it takes the session as it is, and leaves its
  // calls and its idle time as they were. It names no session either: a host
  // told of tool changes is listed the tools of every session's images, and
  // its own tools go on asking for the project, which each session gives.
  server.setRequestHandler("tools/list", (request, ctx) => {
    host.current = clientIdentity(requestClient(server, ctx)) ?? host.current;
    return context.with(contextFromMeta(request.params?._meta), () =>
      context.with(withSession(context.active(), parts.sessions.current().id), () =>
        listAll(
          subscriptions.reach(ctx) ? [parts, ...partsBySession.values()] : [parts],
          partsBySession.size > 0 || parts.project.asksForProject(ctx),
          subscriptions.reach(ctx),
        ),
      ),
    );
  });
  server.setRequestHandler("tools/call", (request, ctx) => {
    host.current = clientIdentity(requestClient(server, ctx)) ?? host.current;
    const asked = parts.project.askRoots(request.params, ctx);
    if (asked !== undefined) {
      return asked;
    }
    const called = forCall(ctx, request.params._meta);
    return context.with(contextFromMeta(request.params._meta), () => {
      const params = imageToolCall(called, request.params);
      return servedCall(called, params, ctx, async () => {
        const call = parts.uses.call(params.name);
        const session = parts.uses.idOf(host.current, request.params._meta);
        const { signal } = ctx.mcpReq;
        let end: CallEnd = "failed";
        try {
          const answered = await answerCall(called, params, signal, session, call, subscriptions.reach(ctx));
          end = signal.aborted ? "cancelled" : answered.result.isError === true ? "failed" : "answered";
          return answered;
        } finally {
          call.ended(end);
        }
      });
    });
  });

  const closing = server.onclose;
  server.onclose = () => {
    for (const { streams } of knownByScope.values()) {
      streams.close();
    }
    parts.uses.end();
    closing?.();
  };

  return server;
}

/**
 * The call `image_call` makes: the same as the host's own call to the image's
 * tool, so that it is served, recorded and refused alike. A call to any other
 * tool is itself, and so is an `image_call` that calls none, for lack of a
 * tool, of arguments or of a project, which `answerCall` answers.
 */
function imageToolCall(
  parts: ServerParts,
  params: { name: string; arguments?: Record<string, unknown> },
): { name: string; arguments?: Record<string, unknown> } {
  if (params.name !== imageCallTool.name) {
    return params;
  }
  const { project, ...given } = params.arguments ?? {};
  const args = answers.lenientArguments(imageCallTool, parts.project.learning ? given : (params.arguments ?? {}));
  if (
    args.tool === undefined ||
    args.arguments === undefined ||
    answers.checkArguments(imageCallTool, args) !== undefined ||
    ownToolNames.has(args.tool as string) ||
    (parts.project.learning && project !== undefined && parts.project.projectGiven(project) !== undefined) ||
    parts.served.current === undefined
  ) {
    return params;
  }
  return { name: args.tool as string, arguments: { ...(args.arguments as Record<string, unknown>), image: args.image } };
}

/**
 * The arguments a tool declares: an image tool's schema's, and `project`
 * while the server learns its project, or, for an
 * image's tool, `image` and those the image the call went to listed for it,
 * or any image listed when it went to none. Unknown, for an image's tool,
 * while no listing it could be in is known.
 */
function declaredArguments(parts: ServerParts, name: string, image: string | undefined): Set<string> | undefined {
  const own = [...imageTools, imageCallTool].find((each) => each.name === name);
  if (own !== undefined) {
    // A server learning its project takes it from any image tool's call.
    return new Set([...Object.keys(own.inputSchema.properties ?? {}), ...(parts.project.learning ? ["project"] : [])]);
  }
  const { schemas } = parts.known().listings;
  const listing = image === undefined ? undefined : schemas.get(image);
  const listed = image === undefined ? [...schemas.values()] : listing === undefined ? [] : [listing];
  if (listed.length === 0) {
    return undefined;
  }
  return new Set(["image", ...listed.flatMap((tools) => Object.keys(tools.get(name)?.properties ?? {}))]);
}

/**
 * A call this server answers, as a SERVER span after the MCP conventions:
 * the request's id, the tool, the protocol version of the connection,
 * the names of its arguments the tool declares and of the others, the
 * session and the call's place in it, whether the tool is an image's, and
 * the host as the request names it; the arguments and the
 * result only when content is turned on. An answer
 * that is an error fails the span as `tool_error`, and a refusal of this
 * server's own says its code. A call that throws, which the host gets as a
 * JSON-RPC error, records its code as `rpc.status_code` and fails the span
 * with that code and its message, unless the code says the request was the
 * caller's fault, as the conventions ask of a server. Every span the
 * call makes carries the session, and what it forwards carries it in its
 * baggage.
 */
function servedCall(
  parts: ServerParts,
  params: { name: string; arguments?: Record<string, unknown> },
  ctx: ServerContext,
  run: () => Promise<Answered>,
): Promise<CallToolResult> {
  const tool = identifierOrOther(params.name);
  const protocolVersion = parts.server.getNegotiatedProtocolVersion();
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  const call = parts.sessions.callStarted();
  return context
    .with(withSession(context.active(), call.session.id), () =>
      inSpan(
        `tools/call ${tool}`,
        SpanKind.SERVER,
        {
          "mcp.method.name": "tools/call",
          "jsonrpc.request.id": String(ctx.mcpReq.id),
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": tool,
          ...(protocolVersion === undefined ? {} : { "mcp.protocol.version": protocolVersion }),
          "network.transport": "pipe",
          "plexus.call.index": call.index,
          "plexus.call.forwarded": !ownToolNames.has(params.name),
          ...clientAttributes(requestClient(parts.server, ctx) as { name?: unknown; version?: unknown } | undefined),
          ...contentAttributes(params.arguments),
        },
        async (span) => {
          let image: string | undefined;
          try {
            const answered = await run();
            image = answered.image;
            if (answered.refusal !== undefined) {
              span.setAttribute("plexus.error.code", answered.refusal);
            }
            if (answered.imageTelemetry !== undefined) {
              span.setAttribute("plexus.image.telemetry", imageTelemetryValue(answered.imageTelemetry));
            }
            if (answered.result.isError) {
              failed(span, "tool_error");
            }
            span.setAttributes(contentAttributes(undefined, answered.result));
            return answered.result;
          } catch (error) {
            span.setAttribute("rpc.status_code", String(answeredCode(error)));
            if (error instanceof PlexusError) {
              span.setAttribute("plexus.error.code", error.code);
            }
            throw error;
          } finally {
            // Without a listing, only `image` is known to be declared, and
            // nothing is said of the other names.
            const declared = declaredArguments(parts, params.name, image);
            span.setAttributes(
              declared === undefined
                ? argumentAttributes(args, new Set(["image"]), { unknown: false })
                : argumentAttributes(args, declared),
            );
          }
        },
        (error) => (serverFailedWith(answeredCode(error)) ? String(answeredCode(error)) : undefined),
        (error) => (error instanceof Error ? error.message : undefined),
      ),
    )
    .finally(() => parts.sessions.callEnded(call.session));
}

/**
 * How long a listing goes on asking an image that takes no connection. A save
 * was measured at 0.1 s for a new image, and at 0.8 s at most for one holding
 * 3 GB or 20 million objects. An image whose MCP server was stopped takes no
 * connection either, and delays each listing by this.
 */
const savingWaitMs = 2_000;

/** How long it waits before it asks again. */
const askAgainMs = 100;

/**
 * The image's tools, asked for again while its VM runs and it refuses or
 * closes the connection, as it does while it saves. The host lists again only
 * when told of a change, so an image left out for a save would stay out.
 */
async function listedOnceSaved(parts: ServerParts, endpoint: Endpoint): Promise<Tool[]> {
  const until = Date.now() + savingWaitMs;
  for (;;) {
    try {
      return await parts.listToolsOf(endpoint, forHost(parts.host));
    } catch (error) {
      const noConnection = isForwardError(error) && (error.kind === "refused" || error.kind === "closed");
      const gone = endpoint.pid !== undefined && !isPidAlive(endpoint.pid);
      if (!noConnection || gone || Date.now() >= until) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, askAgainMs));
  }
}

/**
 * The tools the host is listed: the server's own, and those of the images
 * running in the project of each session given. `image_call` is with them
 * when the host is not `told` that an image's come and go, or when the images
 * define one differently, since a listing holds one definition for a name.
 */
async function listAll(sessions: ServerParts[], asksProject: boolean, told: boolean): Promise<{ tools: Tool[] }> {
  const projects = new Map(sessions.map((parts) => [parts.known(), parts])).values();
  const listed = (await Promise.all([...projects].map(listImages))).flat();
  const byName = new Map<string, Tool[]>();
  for (const tool of listed.flat()) {
    if (!ownToolNames.has(tool.name)) {
      byName.set(tool.name, [...(byName.get(tool.name) ?? []), tool]);
    }
  }
  const forwarded = [...byName.values()];
  const ownTools = [
    ...sessions[0].ownTools,
    ...(!told ? [imageCallTool] : forwarded.some(definedDifferently) ? [imageCallBesideTools] : []),
  ];
  return {
    tools: [
      ...(asksProject ? askingForProject(ownTools) : ownTools),
      ...forwarded.map((tools) => withImageArgument(sharedTool(tools), listed.length)),
    ],
  };
}

/**
 * The tools each running image of the project lists, none for one that cannot
 * list them now, kept as its listings; and a stream opened to each that did.
 */
async function listImages(parts: ServerParts): Promise<Tool[][]> {
  // Until the server knows its project, no image is its own.
  const images = parts.served.current?.images;
  if (images === undefined) {
    return [];
  }
  const { listings, streams } = parts.known();
  const running = answering(await images.list().catch(() => []));
  const answered = await Promise.allSettled(running.map((image) => listedOnceSaved(parts, image.endpoint)));
  const schemas: ListedSchemas = new Map();
  streams.stopHearing(new Set(running.map((image) => image.name)));
  const listed = running.map(({ name, endpoint }, index) => {
    const answer = answered[index];
    // An image that cannot list its tools now leaves the others listed.
    if (answer.status !== "fulfilled") {
      return [];
    }
    streams.hear(name, endpoint);
    schemas.set(name, new Map(answer.value.map((tool) => [tool.name, tool.inputSchema])));
    return answer.value;
  });
  listings.schemas = schemas;
  return listed;
}

/**
 * Attaches the checkout holding the project to an image just created for
 * it, and says how it went: an attach the image refuses leaves the image as
 * it is. Nothing without a project, or for one outside any checkout.
 */
function projectCheckout(served: Served): string | undefined {
  const project = served.current?.project;
  return project === undefined ? undefined : checkoutHolding(project);
}

async function attachProject(parts: ServerParts, endpoint: Endpoint, mcp?: ImageMcp): Promise<answers.ToolAnswer | undefined> {
  const root = projectCheckout(parts.served);
  if (root === undefined) {
    return undefined;
  }
  // MCP before 4.0.0, which says no version and a copy may keep, takes the repository's name as name.
  const named = mcp?.source === "image" && mcp.version === undefined ? "name" : "repository";
  const args = { [named]: checkoutRepository(root), location: root };
  try {
    const result = await parts.callToolOn(endpoint, "repository_attach", args, forHost(parts.host));
    const said = result.content.map((each) => (each.type === "text" ? each.text : "")).join("\n");
    return answers.projectAttached(root, said, result.isError === true);
  } catch (error) {
    return answers.projectAttached(root, error instanceof Error ? error.message : String(error), true);
  }
}

/** Answers a call; a host not `told` that the tools change learns from a start how to call the image's. */
async function answerCall(
  parts: ServerParts,
  params: { name: string; arguments?: Record<string, unknown> },
  signal: AbortSignal,
  session: string,
  call: SessionCall,
  told: boolean,
): Promise<Answered> {
  const name = params.name;
  let args = (params.arguments ?? {}) as Record<string, unknown>;
  const imageTool = [...parts.ownTools, imageCallTool].find((tool) => tool.name === name);
  if (parts.project.learning && imageTool !== undefined && Object.hasOwn(args, "project")) {
    const { project: given, ...rest } = args;
    args = rest;
    const refusal = parts.project.projectGiven(given);
    if (refusal !== undefined) {
      return { result: text(refusal, true), refusal: "invalid-arguments" };
    }
  }
  const serving = parts.served.current;
  if (serving === undefined) {
    const refusal = imageTool === undefined ? answers.texts.noProjectYet() : answers.texts.noProject();
    return { result: text(refusal, true), refusal: "invalid-arguments" };
  }
  const images = serving.images;
  const use: RecordUse = (image, did = {}) =>
    call.used(images, image, {
      id: session,
      ...(parts.host.current === undefined ? {} : { host: parts.host.current }),
      ...(serving.project === undefined ? {} : { project: serving.project }),
      ...did,
    });
  if (imageTool === undefined) {
    const { listings } = parts.known();
    const callOn = async (endpoint: Endpoint, image: string, forwarded: Record<string, unknown>) => {
      const listing = listings.learn(image, endpoint);
      const inputSchema = listings.schemas.get(image)?.get(name);
      try {
        const taken = parts.project.forImageTool(forwarded, inputSchema);
        if ("refusal" in taken) {
          return text(taken.refusal, true);
        }
        use(image);
        return await parts.callToolOn(endpoint, name, taken.args, {
          ...(inputSchema === undefined ? {} : { inputSchema }),
          signal,
          ...forHost(parts.host),
        });
      } finally {
        // An answer faster than the listing waits a little for it.
        if (listing !== undefined) {
          await settledWithin(listing, firstListingWaitMs);
        }
      }
    };
    // Given none, the refusal of a tool the image does not have asks the
    // image for its listing itself, waiting less than a tools/list does.
    const listToolsAt =
      parts.options.listTools ??
      ((endpoint: Endpoint) => listTools(endpoint, { timeoutMs: answers.listingWaitMs, ...forHost(parts.host) }) as Promise<Tool[]>);
    return forward(images, callOn, listToolsAt, name, args, (image) => listings.toolsOf(image));
  }
  const given = answers.lenientArguments(imageTool, args);
  const refusal = answers.checkArguments(imageTool, given);
  if (refusal !== undefined) {
    return { result: text(refusal, true), refusal: "invalid-arguments" };
  }
  if (name === imageCallTool.name) {
    return describeImageTools(parts, images, given as { image: string; tool?: string });
  }
  try {
    const args = name === "image_delete" ? await withDeleteScope(given, serving, parts.options.imagesIn) : given;
    const answer = await answerImageTool(images, name, args, {
      enrolled: parts.options.telemetry === true,
      ...(parts.options.endpointNamed === undefined ? {} : { endpointNamed: parts.options.endpointNamed }),
      session,
    }, use, {
      ...serving,
      imagesIn: parts.options.imagesIn,
      ...(parts.options.display === undefined ? {} : { display: parts.options.display }),
    }, parts.launches, {
      checkout: () => projectCheckout(parts.served),
      attach: (endpoint, mcp) => attachProject(parts, endpoint, mcp),
    });
    const starts = name === "image_start" || (name === "image_create" && given.start !== false);
    if (starts || name === "image_stop" || (name === "image_delete" && args.scope === undefined)) {
      await parts.toolListChanged();
    }
    return { result: text(answers.render(starts && !told ? answers.calledThrough(answer, given.image as string) : answer)) };
  } catch (error) {
    // An image that stopped without saving has gone all the same.
    if (error instanceof PlexusError && error.code === "stopped-unsaved") {
      await parts.toolListChanged();
    }
    return refused(error);
  }
}

/** An `image_call` that calls no tool: the tools the image lists, or what the one named takes. */
async function describeImageTools(
  parts: ServerParts,
  images: ImagesApi,
  { image, tool }: { image: string; tool?: string },
): Promise<Answered> {
  if (tool !== undefined && ownToolNames.has(tool)) {
    return { result: text(answers.texts.callDirectly(tool), true), refusal: "invalid-arguments" };
  }
  let target: Reachable;
  try {
    target = images.answering(image) ?? (await named(images, image));
  } catch (error) {
    return refused(error);
  }
  let tools: Tool[];
  try {
    tools = await listedOnceSaved(parts, target.endpoint);
  } catch (error) {
    const answer = await answers.callFailed(target.name, "tools/list", error, async () => (await images.list(target.name))[0]);
    return { result: answer === undefined ? failure(error) : text(answers.render(answer), true), image: target.name };
  }
  parts.known().listings.schemas.set(target.name, new Map(tools.map((each) => [each.name, each.inputSchema])));
  if (tool === undefined) {
    return { result: text(answers.render(answers.imageToolsListed(target.name, tools))), image: target.name };
  }
  const found = tools.find((each) => each.name === tool);
  return found === undefined
    ? {
        result: text(answers.texts.toolNotListed(target.name, tool, answers.meantTool(tool, tools.map((each) => each.name))), true),
        image: target.name,
      }
    : { result: text(answers.render(answers.imageToolTaken(target.name, found))), image: target.name };
}

/**
 * How long a server asked to close waits for the disposable images it
 * launched to stop: less than a host that sent a signal waits before killing
 * it.
 */
const closeWaitMs = 1_500;

/** How long a VM a closing server stops, then what the VM started, have to end: no image is asked to quit then. */
const closeKillGrace: Partial<KillGrace> = { killGraceMs: 500, groupGraceMs: 1_000 };

/** Where a server is served: stdio unless given streams, and what asks it to close. */
export interface Connection {
  input?: Readable;
  output?: Writable;
  /**
   * Aborted to close the server, as a signal to the process asks: it takes
   * no more calls, and stops what it launched within `closeWaitMs`.
   */
  closing?: AbortSignal;
  closeWaitMs?: number;
  /** How a VM is killed outright, at once, when the close runs out of time. */
  killNow?: (pid: number) => void;
}

/**
 * Serves over stdio, in either era, and returns once the host closes its
 * input, or the server is asked to close, and the disposable images it
 * launched are stopped, killed without being asked to quit. Once asked to
 * close, whenever that comes, it returns within the close's wait, since a
 * host that sends a signal kills the process soon after: the VMs of those
 * images that still run then are killed outright first.
 */
export async function runPlexusMcpServer(options: PlexusMcpServerOptions, connection: Connection = {}): Promise<void> {
  const input = connection.input ?? process.stdin;
  const closing = connection.closing;
  const closed = new Promise<void>((resolve) => {
    input.once("end", resolve);
    input.once("close", resolve);
    closing?.addEventListener("abort", () => resolve(), { once: true });
    if (closing?.aborted) {
      resolve();
    }
  });
  const launches = new Launches(connection.killNow);
  const served: Served = {};
  const transport = new StdioServerTransport(input, connection.output ?? process.stdout);
  // The opening message pins the connection to its era, and to one server.
  const subscriptions = new ToolChangeSubscriptions();
  const sessionProjects: SessionProject[] = [];
  const handle = serveStdio(() => createPlexusMcpServer(options, launches, served, subscriptions, sessionProjects), { transport });
  ignoreRootsChanges(transport);
  readSubscriptions(transport, subscriptions);
  await closed;
  const projects = [{ served, launches }, ...sessionProjects];
  projects.forEach((project) => project.launches.close());
  await handle.close().catch(() => undefined);
  const doomed = new Set<number>();
  const stopping = Promise.all(
    projects.map(async (project) => {
      if (project.served.current !== undefined) {
        await stopDisposables(project.served.current.images, project.launches, closeKillGrace, doomed);
      }
    }),
  );
  if (!(await settledInTime(stopping, closing, connection.closeWaitMs ?? closeWaitMs))) {
    for (const pid of doomed) {
      launches.killNow(pid);
    }
  }
}

/**
 * Has a served transport drop the notice that the host's roots changed: the
 * host is asked for them once, so nothing follows it. Antigravity sends it
 * right after `server/discover`, without a 2026-07-28 envelope, and the SDK
 * would then take the host for one of the 2025 era: it would refuse to ask
 * for its roots, and to tell it of the tools that change.
 */
function ignoreRootsChanges(transport: StdioServerTransport): void {
  const receive = transport.onmessage;
  transport.onmessage = (message) => {
    if (!("method" in message && message.method === "notifications/roots/list_changed")) {
      receive?.(message);
    }
  };
}

/** Has `subscriptions` read each message a served transport receives, before the server does, and each it sends. */
function readSubscriptions(transport: StdioServerTransport, subscriptions: ToolChangeSubscriptions): void {
  const receive = transport.onmessage;
  transport.onmessage = (message) => {
    subscriptions.received(message);
    receive?.(message);
  };
  const send = transport.send.bind(transport);
  transport.send = (message) => {
    subscriptions.sent(message);
    return send(message);
  };
}

/** Whether the work settled before `boundMs` passed since `closing` aborted, whenever it does. */
async function settledInTime(work: Promise<unknown>, closing: AbortSignal | undefined, boundMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  let arm: (() => void) | undefined;
  const outOfTime = new Promise<boolean>((resolve) => {
    arm = () => {
      timer = setTimeout(() => resolve(false), boundMs);
    };
    if (closing?.aborted) {
      arm();
    } else {
      closing?.addEventListener("abort", arm, { once: true });
    }
  });
  try {
    return await Promise.race([work.then(() => true, () => true), outOfTime]);
  } finally {
    clearTimeout(timer);
    closing?.removeEventListener("abort", arm!);
  }
}

/**
 * Stops, and so deletes, each disposable image whose VM the server launched
 * and that still runs it: it served one check of the session that ends. An
 * image the server found running, or that another launched since, may be
 * another session's. A start still waiting for such an image is ended with
 * it. Given `kill`, the images are not asked to quit. The VMs it stops go in
 * `doomed` first.
 */
export async function stopDisposables(
  images: ImagesApi,
  launches: Launches,
  kill?: Partial<KillGrace>,
  doomed = new Set<number>(),
): Promise<void> {
  // A start that has not answered launched its VM moments ago: no listing
  // needs to say it is that start's.
  for (const image of launches.starting.keys()) {
    if (launches.disposable.has(image)) {
      launches.vms.get(image)?.forEach((pid) => doomed.add(pid));
    }
  }
  if (launches.vms.size === 0) {
    return;
  }
  const rows = await images.list().catch(() => []);
  const ours = rows.filter(
    (row) => row.disposable === true && (launches.vms.get(row.name) ?? []).some((pid) => row.pids.includes(pid)),
  );
  ours.forEach((row) => row.pids.forEach((pid) => doomed.add(pid)));
  const options = kill === undefined ? undefined : { kill };
  await Promise.allSettled(
    ours.map(async (row) => {
      const start = launches.starting.get(row.name);
      if (start === undefined) {
        await images.stop(row.name, options);
        return;
      }
      // The start holds the image: once its VM is killed, it fails and lets go.
      await images.stop(row.name, options).catch(() => undefined);
      await start.catch(() => undefined);
      await images.stop(row.name, options);
    }),
  );
}

/** The checkout holding the project, if any, and its attach to an image just started. */
interface ProjectCheckout {
  checkout: () => string | undefined;
  attach: (endpoint: Endpoint, mcp?: ImageMcp) => Promise<answers.ToolAnswer | undefined>;
}

/** The repository name a checkout is attached under: Iceberg names a clone after its directory, and so does a user. */
function checkoutRepository(root: string): string {
  return path.basename(root);
}

/** Runs an image tool whose arguments keep its schema, and says what it did. */
async function answerImageTool(
  images: ImagesApi,
  name: string,
  args: Record<string, unknown>,
  asker: answers.Asker,
  use: RecordUse,
  scopes: Pick<PlexusMcpServerOptions, "scope" | "earlierScope" | "imagesIn" | "display">,
  launches: Launches,
  project: ProjectCheckout = { checkout: () => undefined, attach: async () => undefined },
): Promise<answers.ToolAnswer> {
  const image = args.image as string;
  const display = (args.display as Display | undefined) ?? scopes.display;
  switch (name) {
    case "image_templates":
      return answers.templates(await images.templates());
    case "image_create": {
      const checkout = args.from === undefined || args.start === false ? undefined : project.checkout();
      const result = await images.create(image, {
        ...(args.template === undefined ? {} : { template: args.template as string }),
        ...(args.category === undefined ? {} : { category: args.category as string }),
        ...(args.from === undefined ? {} : { from: args.from as string }),
        ...(checkout === undefined ? {} : { attaches: checkout }),
        ...(args.disposable === true ? { disposable: true } : {}),
        ...(args.fresh === true ? { fresh: true } : {}),
      });
      use(image, { created: true });
      const created = answers.created(result, asker, {
        ...(result.template === undefined || result.template === args.template ? {} : { template: result.template }),
        started: args.start !== false,
      });
      if (args.start === false) {
        return created;
      }
      let started: Started;
      try {
        started = await startImage(images, image, display === undefined ? {} : { display }, asker, use, launches);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new PlexusError(
          error instanceof PlexusError ? error.code : "start-failed",
          answers.texts.createdNotStarted(image, reason),
        );
      }
      const both = answers.both(created, started.answer);
      const attached = await project.attach(started.endpoint, result.mcp);
      return attached === undefined ? both : answers.both(both, attached);
    }
    case "image_start":
      return (await startImage(images, image, display === undefined ? {} : { display }, asker, use, launches))
        .answer;
    case "image_stop":
      return eachImage(args.image, async (each) =>
        answers.stopped(await images.stop(each, args.save === true ? { save: true } : {})),
      );
    case "image_delete": {
      // withDeleteScope read the scope given: one left is another project's.
      const scope = args.scope as DeleteScope | undefined;
      if (scope !== undefined) {
        return deleteInScope(scopes.imagesIn(scope.scope, scope.earlierScope), scope.scope, args.image);
      }
      return eachImage(args.image, async (each) => {
        if (args.stop === true) {
          const stopped = await images.stop(each);
          // A disposable image's stop deleted it.
          if (stopped.deleted !== true) {
            await images.delete(each);
          }
          return stopped.quit === true || stopped.killed.length > 0 ? answers.stoppedAndDeleted(each) : answers.deleted({ name: each });
        }
        try {
          return answers.deleted(await images.delete(each));
        } catch (error) {
          // The library's words name image_stop; this tool can stop it itself.
          if (error instanceof PlexusError && error.code === "image-running") {
            const pids = error.details?.pids ?? [];
            throw new PlexusError("image-running", answers.texts.deleteRunningUnlessStopped(each, pids), error.details);
          }
          throw error;
        }
      });
    }
    default: {
      if (args.all === true) {
        return everyScope(scopes, args.image as string | undefined, asker);
      }
      if (args.image === undefined) {
        return answers.list(await images.list(), asker);
      }
      const [row] = await images.list(image);
      return answers.image(row, asker);
    }
  }
}

/** Records that the session of the call uses the image, and whether it created or started it. */
type RecordUse = (image: string, did?: Pick<SessionUse, "created" | "started">) => void;

/** A start's answer, and the endpoint the image then answers at. */
interface Started {
  answer: answers.ToolAnswer;
  endpoint: Endpoint;
}

/**
 * Starts the image and says so, naming it when another image runs, and
 * saying when it ran already though this session never started it, or another
 * one uses it.
 */
async function startImage(
  images: ImagesApi,
  image: string,
  options: { display?: Display },
  asker: answers.Asker,
  use: RecordUse,
  launches: Launches,
): Promise<Started> {
  // Listed first, for the script every start files in, the MCP it holds,
  // whether the image is disposable and whether another image runs; the
  // start itself refuses an image that is not there.
  const rows = await images.list().catch(() => []);
  const before = rows.find((each) => each.name.toLowerCase() === image.toLowerCase());
  const disposable = before?.disposable === true;
  const starting = images.start(image, {
    ...options,
    onLaunch: (pid) => launches.launching(image, pid, disposable),
  });
  launches.starting.set(image, starting);
  let result: Awaited<typeof starting>;
  try {
    result = await starting;
  } finally {
    if (launches.starting.get(image) === starting) {
      launches.starting.delete(image);
    }
  }
  const answer = answers.started(result, before, asker);
  const sentences = [
    answer.summary,
    ...(result.alreadyRunning ? answers.othersUse(before, asker) : []),
    // True by construction: a call that names no image goes to the only one
    // that answers, so the image is named only beside another.
    ...(rows.some((each) => each.name !== result.name && each.running) ? [answers.texts.passImage(result.name)] : []),
    // Only a restart opens the window of an image running headless.
    ...(result.alreadyRunning && options.display === "interactive" && result.display === "headless"
      ? [answers.texts.runsHeadless()]
      : []),
  ];
  use(result.name, result.alreadyRunning === true ? {} : { started: true });
  if (result.alreadyRunning !== true) {
    launches.started(result.name, result.pids);
  }
  return { answer: { ...answer, summary: sentences.join(" ") }, endpoint: result.endpoint };
}

/** Another project's scope an image_delete reaches, and the scope it replaced when it is a path's. */
interface DeleteScope {
  scope: string;
  earlierScope?: string;
}

/**
 * An image_delete's arguments with the scope it names read, leniently: a
 * project directory's path is that project's scope, and its earlier one; a
 * scope as image_list printed it is itself; a bare name, cleaned up as a
 * folder's, is the one scope of that name, with a hash or without, and
 * several are refused, naming them. A scope that is this server's, or the one
 * it replaced, in any case, is dropped, as none was given.
 */
async function withDeleteScope(
  args: Record<string, unknown>,
  own: Pick<Serving, "scope" | "earlierScope">,
  imagesIn: PlexusMcpServerOptions["imagesIn"],
): Promise<Record<string, unknown>> {
  const { scope: given, ...rest } = args;
  if (typeof given !== "string" || given.trim() === "") {
    return rest;
  }
  const text = given.trim();
  let found: DeleteScope;
  if (path.isAbsolute(text) || /[\\/]/.test(text)) {
    found = { scope: scopeOfProject(text), earlierScope: earlierScopeOfProject(text) };
  } else {
    let name: string;
    try {
      name = checkScope(text) as string;
    } catch {
      name = earlierScopeOfProject(text);
    }
    const stored = (await imagesIn(undefined).list()).flatMap((row) => scopeOfDisk(row.name)?.scope ?? []);
    const named = scopesNamed(name, stored);
    const others = named.filter((each) => !isOwnScope(each, own));
    if (others.length > 1 || (others.length === 1 && named.length > others.length)) {
      throw new PlexusError("invalid-arguments", answers.texts.severalScopesNamed(text, named));
    }
    found = { scope: others[0] ?? (named.length > 0 ? (own.scope as string) : name) };
  }
  return isOwnScope(found.scope, own) ? rest : { ...rest, scope: found };
}

function isOwnScope(scope: string, own: Pick<Serving, "scope" | "earlierScope">): boolean {
  return [own.scope, own.earlierScope].some((each) => each !== undefined && each.toLowerCase() === scope.toLowerCase());
}

/**
 * The images of every scope, each named as in its scope, those of another
 * scope with their scope; an image whose directory names no scope is in none.
 * Named, only the images of that name.
 */
async function everyScope(
  scopes: Pick<PlexusMcpServerOptions, "scope" | "earlierScope" | "imagesIn">,
  name: string | undefined,
  asker: answers.Asker,
): Promise<answers.ToolAnswer> {
  const own = scopes.scope?.toLowerCase();
  const earlier = scopes.earlierScope?.toLowerCase();
  const scoped = (await scopes.imagesIn(undefined).list()).flatMap((row) => {
    const split = scopeOfDisk(row.name);
    return split === undefined || (name !== undefined && split.name.toLowerCase() !== name.toLowerCase())
      ? []
      : [{ row: { ...row, name: split.name }, scope: split.scope }];
  });
  if (name !== undefined && scoped.length === 0) {
    return { summary: answers.texts.noImageInAnyScope(name), warnings: [], fields: [] };
  }
  // The earlier scope's images are this scope's, but for those an image of
  // this scope hides, which are reached as another scope's.
  const ownNames = new Set(scoped.filter(({ scope }) => scope.toLowerCase() === own).map(({ row }) => row.name.toLowerCase()));
  const shown = (scope: string, row: { name: string }) =>
    scope.toLowerCase() === own || (scope.toLowerCase() === earlier && !ownNames.has(row.name.toLowerCase()))
      ? undefined
      : scope;
  const scopeOf = new Map(
    scoped.flatMap(({ row, scope }) => {
      const other = shown(scope, row);
      return other === undefined ? [] : [[row, other] as const];
    }),
  );
  const count = new Set(scoped.map(({ row, scope }) => (shown(scope, row) ?? own ?? "").toLowerCase())).size;
  return answers.list(
    scoped.map(({ row }) => row),
    asker,
    { scopeOf, scopes: count },
  );
}

/**
 * A delete in another scope: a running image there is refused, stop or not,
 * since it is likely a live session's.
 */
function deleteInScope(images: ImagesApi, scope: string, given: unknown): Promise<answers.ToolAnswer> {
  return eachImage(
    given,
    async (each) => {
      try {
        return answers.deletedInScope(await images.delete(each), scope);
      } catch (error) {
        if (error instanceof PlexusError && error.code === "image-running") {
          throw new PlexusError("image-running", answers.texts.deleteRunningInScope(each, scope), error.details);
        }
        if (error instanceof PlexusError && error.code === "no-such-image") {
          throw new PlexusError("no-such-image", answers.texts.noSuchImagesInScope([each], scope));
        }
        throw error;
      }
    },
    (missing) => answers.texts.noSuchImagesInScope(missing, scope),
  );
}

/**
 * A stop or a delete of one image, answered as it is, refusal included; or of
 * several, in turn: the answer says what each did and why any was not done,
 * and is a refusal only when none was. `noSuch` says the names of no image,
 * once.
 */
async function eachImage(
  given: unknown,
  act: (name: string) => Promise<answers.ToolAnswer>,
  noSuch: (names: readonly string[]) => string = answers.texts.noSuchImages,
): Promise<answers.ToolAnswer> {
  if (!Array.isArray(given)) {
    return act(given as string);
  }
  const done: answers.ToolAnswer[] = [];
  const refusals: unknown[] = [];
  const missing: string[] = [];
  for (const name of given as string[]) {
    try {
      done.push(await act(name));
    } catch (error) {
      if (error instanceof PlexusError && error.code === "no-such-image") {
        missing.push(name);
      }
      refusals.push(error);
    }
  }
  // The names of no image, said once.
  const messages = [
    ...(missing.length > 1 ? [noSuch(missing)] : []),
    ...refusals
      .filter((error) => missing.length <= 1 || !(error instanceof PlexusError && error.code === "no-such-image"))
      .map((error) => (error instanceof Error ? error.message : String(error))),
  ];
  if (done.length === 0) {
    const first = refusals[0];
    throw first instanceof PlexusError ? new PlexusError(first.code, messages.join("\n")) : new Error(messages.join("\n"));
  }
  return answers.several(done, messages);
}

interface Reachable {
  name: string;
  endpoint: Endpoint;
  telemetry?: ImageTelemetry;
}

/** A row as a call reaches it: its name, its endpoint, and whether it records, when it says. */
function reachable(row: ImageInfo): Reachable {
  return { name: row.name, endpoint: endpointOf(row), ...(row.telemetry === undefined ? {} : { telemetry: row.telemetry }) };
}

/** The images a call can reach now: those `endpointOf` answers for. */
function answering(rows: readonly ImageInfo[]): Reachable[] {
  return rows.flatMap((row) => {
    try {
      return [reachable(row)];
    } catch {
      return [];
    }
  });
}

/**
 * The `image` argument of an image's tool. It names no image: a host keeps
 * the schema it fetched, through the images started and stopped since, and
 * the scope's images include other sessions'.
 */
const imageProperty = { type: "string", description: "The image to call, as image_list names it." } as const;

/** The image's tool with the `image` argument, required unless only one image runs. */
function withImageArgument(tool: Tool, running: number): Tool {
  const required = tool.inputSchema.required ?? [];
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: { ...tool.inputSchema.properties, image: imageProperty },
      required: running === 1 ? required : [...required, "image"],
    },
  };
}

/** The one argument of a forwarded call this server reads; the rest is the image's to check. */
const imageArgument: Tool["inputSchema"] = { type: "object", properties: { image: { type: "string" } } };

/**
 * A call to a tool of an image: to the image it names, or, naming none, to
 * the only one that answers. An answer the image gives, an error or not,
 * passes as it is. `listToolsAt` lists the image's tools when it answers
 * that it has no such tool.
 */
async function forward(
  images: ImagesApi,
  callOn: (endpoint: Endpoint, image: string, args: Record<string, unknown>) => Promise<CallToolResult>,
  listToolsAt: PlexusMcpServerOptions["listTools"],
  name: string,
  args: Record<string, unknown>,
  toolsOf: (image: Reachable) => Promise<ReadonlySet<string> | undefined>,
): Promise<Answered> {
  const { image: given, ...rest } = args;
  const { image } = answers.lenientArguments({ inputSchema: imageArgument }, given === undefined ? {} : { image: given });
  const refusal = answers.checkArguments({ name, inputSchema: imageArgument }, image === undefined ? {} : { image });
  if (refusal !== undefined) {
    return { result: text(refusal, true), refusal: "invalid-arguments" };
  }

  let target: Reachable;
  try {
    target =
      images.answering(image as string | undefined) ??
      (image === undefined ? await onlyAnswering(images, name, toolsOf) : await named(images, image as string));
  } catch (error) {
    // No image to ask has the tool: said as an image that lacks it says it.
    if (error instanceof NoImageHasTool) {
      return { result: text(error.message, true) };
    }
    return refused(error);
  }
  const recording = target.telemetry === undefined ? {} : { imageTelemetry: target.telemetry };
  // What the image logs from now on, the call may have made it log. The debug
  // log dates its entries by this machine's clock.
  const sent = Date.now();
  try {
    return { result: await callOn(target.endpoint, target.name, rest), image: target.name, ...recording };
  } catch (error) {
    const answer = await answers.callFailed(
      target.name,
      name,
      error,
      async () => (await images.list(target.name))[0],
      listToolsAt,
      () => images.loggedError(target.name, sent),
    );
    // A cancelled call is answered nothing: the host gave up on it.
    return { result: answer === undefined ? failure(error) : text(answers.render(answer), true), image: target.name, ...recording };
  }
}

/** The image named, or the library's refusal of a missing or invalid name, or why it takes no call. */
async function named(images: ImagesApi, image: string): Promise<Reachable> {
  const [row] = await images.list(image);
  return reachable(row);
}

/**
 * Where a call naming no image goes: the only image that answers or, of
 * several, the only one that lists the tool. When none of them lists it, that
 * is said as an image that lacks a tool says it; when several do, or a
 * listing did not come, the call must name one.
 */
async function onlyAnswering(
  images: ImagesApi,
  tool: string,
  toolsOf: (image: Reachable) => Promise<ReadonlySet<string> | undefined>,
): Promise<Reachable> {
  const rows = await images.list();
  const reachable = answering(rows);
  if (reachable.length === 1) {
    return reachable[0];
  }
  if (reachable.length > 1) {
    const listings = await Promise.all(reachable.map(async (each) => ({ each, tools: await toolsOf(each) })));
    const holders = listings.filter(({ tools }) => tools?.has(tool)).map(({ each }) => each);
    // An image whose listing did not come may hold the tool too.
    const allListed = listings.every(({ tools }) => tools !== undefined);
    if (holders.length === 1 && allListed) {
      return holders[0];
    }
    if (holders.length === 0 && allListed) {
      const listed = listings.flatMap(({ tools }) => [...(tools ?? [])]);
      const meant = answers.meantTool(tool, [...new Set(listed)]);
      const meantBy = listings.filter(({ tools }) => meant !== undefined && tools?.has(meant)).map(({ each }) => each.name);
      throw new NoImageHasTool(
        answers.texts.noImageHasTool(
          reachable.map((each) => each.name),
          tool,
          meant !== undefined && meantBy.length === 1 ? { tool: meant, image: meantBy[0] } : undefined,
        ),
      );
    }
    throw new Refusal(
      "several-images",
      answers.texts.severalAnswer((holders.length > 1 ? holders : reachable).map((each) => each.name)),
    );
  }
  const running = rows.filter((row) => row.running);
  if (running.length === 1) {
    return { name: running[0].name, endpoint: endpointOf(running[0]) };
  }
  if (running.length > 1) {
    throw new Refusal("none-takes-calls", answers.texts.noneTakesCalls(running.map((row) => row.name)));
  }
  throw new Refusal(
    "no-image-running",
    answers.texts.noImageRunning(
      tool,
      rows.filter((row) => row.state === "stopped").map((row) => row.name),
    ),
  );
}

/** A refusal of this server's own: its message as the answer, and its code. */
function refused(error: unknown): Answered {
  return {
    result: failure(error),
    refusal: error instanceof PlexusError || error instanceof Refusal ? error.code : "_OTHER",
  };
}

/** A refusal is its message alone: what happened and what to do. */
function failure(error: unknown): CallToolResult {
  return text(error instanceof Error ? error.message : String(error), true);
}

function text(value: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}
