import type { ProcessFailures } from "./images/processFailures.js";
import type { KillGrace } from "./launcher/kill.js";
import type { StartedVm } from "./launcher/port.js";

export type Display = "headless" | "interactive";

/** An MCP server an image runs: `http://127.0.0.1:<port><path>`. */
export interface Endpoint {
  url: string;
  /** The VM that wrote it, when the image or its command line tells. */
  pid?: number;
}

export interface Template {
  name: string;
  category: string;
  /**
   * The name is in more than one category: a create takes the one in
   * `Official distributions`, else in `Deprecated distributions`, and
   * otherwise needs the category.
   */
  ambiguous?: true;
}

/**
 * What an image is doing, as observed when asked:
 *
 * - `creating`: a create is still preparing it, whatever VM runs it.
 * - `unfinished`: the create that made it ended before it was done; only
 *   `delete` takes it.
 * - `stopped`: no VM runs it.
 * - `starting`: a start of this PLexus launched it, and its MCP server has
 *   not said where it answers yet.
 * - `running`: it takes calls at its `endpoint`.
 * - `unreachable`: a VM runs it and it takes no calls through PLexus;
 *   `endpointProblem` says why.
 */
export type ImageState = "creating" | "unfinished" | "stopped" | "starting" | "running" | "unreachable";

/**
 * Why an image records no calls through OpenTelemetry:
 *
 * - `not-asked`: the PLexus that made it, or that started it, was not asked
 *   to enroll images in OpenTelemetry;
 * - `base-failed`: the base holding MCP's `Telemetry` group could not be
 *   built, so it is a copy of the base without it;
 * - `load-failed`: loading MCP with its `Telemetry` group failed in a copy
 *   of another image, so the image was copied again without that group;
 * - `no-backend`: its MCP has no OpenTelemetry backend;
 * - `switch-failed`: its MCP server did not switch to that backend when it
 *   started.
 */
export type TelemetryOffReason = "not-asked" | "base-failed" | "load-failed" | "no-backend" | "switch-failed";

/** Whether an image records its calls through OpenTelemetry; when not, why, and the failure's own words for one that failed. */
export type ImageTelemetry = { on: true } | { on: false; reason?: TelemetryOffReason; detail?: string };

/**
 * How MCP got into an image: the pinned release, a script, which every start
 * files in again when `everyStart` says so, or the image it was copied from,
 * whose MCP it kept: its version when that MCP says it.
 */
export type ImageMcp =
  | { source: "pin"; version: string }
  | { source: "script"; script: string; everyStart?: true }
  | { source: "image"; version?: string };

/** One image, as observed when asked. */
export interface ImageInfo {
  /** The name the caller uses, without the scope. */
  name: string;
  /** The absolute path of its image file. */
  path: string;
  state: ImageState;
  /** A VM runs this image file now, whatever its state. */
  running: boolean;
  pids: number[];
  display?: Display;
  /** Only when it belongs to a VM running this image. */
  endpoint?: Endpoint;
  /** Why an `unreachable` image takes no calls, in words for a person. */
  endpointProblem?: string;
  template?: string;
  /** The image file of the image it was copied from, for a copy. */
  from?: string;
  /** As Pharo says it: `14.0`. */
  pharoVersion?: string;
  mcp?: ImageMcp;
  /**
   * Whether it records its calls through OpenTelemetry: for a running image,
   * what its start did; otherwise what its create gave it, whether a start
   * that enrolls it records them. Absent when neither said.
   */
  telemetry?: ImageTelemetry;
  /**
   * When it was last used, as an ISO date and time: the later of its last
   * start and its last save. Absent when neither left a file.
   */
  lastUsed?: string;
  /** The size of its image file, in bytes. */
  imageBytes?: number;
  /** Its create made it disposable: every stop deletes it. */
  disposable?: true;
  /**
   * The sessions of agent hosts that used it through `plexus mcp`, the latest
   * first. Absent when none did.
   */
  sessions?: ImageSession[];
}

/** A session of an agent host that created an image, started it or called its tools. */
export interface ImageSession {
  /** The id its host gives it, or one `plexus mcp` made for its process when the host gives none. */
  id: string;
  /** The host, as it names itself. */
  host?: { name: string; version: string };
  /** The directory of its project, when the server knows it. */
  project?: string;
  /** It created the image. */
  created?: true;
  /** It started the image, at least once. */
  started?: true;
  /** When it first used the image, as an ISO date and time. */
  firstUsed: string;
  /** When it last did. */
  lastUsed: string;
  /** The `plexus mcp` process serving it, while that runs: of several, one that runs a call, else the latest used. */
  pid?: number;
  /** Its latest calls that used the image, and all those still running, the latest first. */
  calls?: ImageCall[];
}

/** A session's call that used an image: of one of the image's tools, or a create or start of the image. */
export interface ImageCall {
  tool: string;
  /** When it was made, as an ISO date and time. */
  started: string;
  /** When it was answered or cancelled: absent while it runs, and when its server ended before. */
  ended?: string;
  /** Its answer was an error. */
  failed?: true;
  /** The host gave up on it before its answer. */
  cancelled?: true;
  running?: true;
}

/**
 * The image a create made, as `list` would show it, and how long the create
 * took. `olderBuild` says why it holds an earlier build of its template than
 * the template's archive has now: building from that one failed.
 */
export type CreateResult = ImageInfo & {
  seconds: number;
  olderBuild?: string;
  /** For a copy: a VM ran the image copied, so the copy holds what it last saved. */
  sourceRunning?: true;
  /**
   * For a copy: the Iceberg repositories it kept whose clone is outside it,
   * elsewhere on this machine, which other images may write too, or with
   * none here.
   */
  repositories?: { elsewhere: number; missing: number };
};

/** The time range `Images.logs` reads: either end left out is open. */
export interface LogsOptions {
  /**
   * What was logged from then on: an ISO date and time, or a Date. Without
   * an offset it is this machine's time, and a day alone its start.
   */
  from?: string | Date;
  /** What was logged up to then; a day alone is up to its end. */
  to?: string | Date;
}

/** What an image logged in a time range, as `Images.logs` answers it. */
export interface ImageLogs {
  /** The name the caller uses, without the scope. */
  name: string;
  /**
   * The entries of its debug log, `PharoDebug.log` beside its image file,
   * dated in the range: each an error the image did not handle, with its
   * stack. The last ten of the log's last 16 MiB, the earliest first, each
   * cut to its head.
   */
  debugLog: DebugLogEntry[];
  /** How many entries of the range came before those ten. */
  earlierEntries?: number;
  /**
   * When the debug log is longer than what is read, from when it was read,
   * as an ISO date and time: its first entry read, or its last write when no
   * entry was whole. Nothing logged before is in `debugLog` or counted.
   */
  debugLogFrom?: string;
  /**
   * What the VM of each start printed, the end of it: the starts that began
   * before the range's end and printed after its start.
   */
  starts: StartOutput[];
}

export interface DebugLogEntry {
  /** When it was logged, as an ISO date and time: the log writes this machine's local time. */
  time: string;
  /** The entry as the log holds it: the error, its date, the VM, the image and the stack. */
  text: string;
}

export interface StartOutput {
  /** When the start launched the VM, as an ISO date and time. */
  started: string;
  /** The end of what the VM printed on its standard output, absent when it printed nothing. */
  stdout?: string;
  /**
   * The end of what it printed on its standard error, then a line of
   * PLexus's own that says how the VM ended, when the process that started it
   * still ran then; absent when there is neither.
   */
  stderr?: string;
}

export interface StartResult {
  name: string;
  pids: number[];
  endpoint: Endpoint;
  display: Display;
  seconds: number;
  /** Whether its server records its calls through OpenTelemetry, and why not: see `ImageInfo.telemetry`. */
  telemetry?: ImageTelemetry;
  /** The image was already running and answering, and was left as it was. */
  alreadyRunning?: true;
  /** Its VM hung or crashed before it reached PLexus's start script, and the image was started again. */
  startedAgain?: true;
  /** How many of its VMs crashed so, when any did. */
  vmCrashes?: number;
  /** The processes that failed in the image's last run, when nothing told them yet. */
  processFailures?: ProcessFailures;
}

export interface StopResult {
  name: string;
  /** The VMs killed: those left after the image quit or saved, or every one that ran it when it did neither. */
  killed: number[];
  /** The image quit without saving when asked. */
  quit?: true;
  /** The image saved itself and quit. */
  saved?: true;
  /** The image was disposable, and is deleted. */
  deleted?: true;
  /** The processes of the image that failed, when nothing told them yet. */
  processFailures?: ProcessFailures;
}

export interface DeleteResult {
  name: string;
}

export interface CreateOptions {
  /**
   * The template's name, found in the template list as `chooseTemplate` says:
   * a mainline Pharo or Moose version such as `14` names its template, and
   * none is the current stable Pharo.
   */
  template?: string;
  /** Resolved from the template list when absent. */
  category?: string;
  /**
   * An image to copy instead of a template: the path of its image file or of
   * the directory holding it, such as a Pharo Launcher image, or the name of
   * an image of this scope. The copy keeps an MCP the image has, and gets the
   * pinned one otherwise, and keeps its Iceberg repositories; the image copied
   * is only read. Takes no template, category or `fresh`.
   */
  from?: string;
  /**
   * For a copy: the directory of a checkout attached to it once started,
   * such as the project's. A repository the image copied has registered
   * under the name of the checkout's repository, or at the checkout, is
   * forgotten in the copy, so that the attach takes its place, and one
   * holding one of its packages under another name is kept with no location;
   * the clone of either in the copy is deleted.
   */
  attaches?: string;
  /** Filed in instead of loading the pinned MCP; relative to the working directory. */
  script?: string;
  /** File the script in at every start as well. */
  everyStart?: boolean;
  /**
   * For an image that will hold no work to keep: every stop deletes it, and
   * refuses to save it. It cannot be changed later.
   */
  disposable?: boolean;
  /**
   * Builds the template's base again from its archive as it is now, rather
   * than copying the one kept. A template not released yet does so whenever
   * its archive changed. A script builds from the archive every time.
   */
  fresh?: boolean;
  /**
   * Told what tells the image from one made since under its name, once it is
   * in the store.
   *
   * @internal `plexus mcp`'s, which may have to delete it as it closes.
   */
  onCreated?: (imageIdentity: string) => void;
}

export interface StartOptions {
  display?: Display;
  /** How long the image has to answer: 300000 unless given. */
  timeoutMs?: number;
  /**
   * Start the image only if it is still the one with this identity.
   *
   * @internal `plexus mcp`'s, which starts what it just created.
   */
  imageIdentity?: string;
  /**
   * Told of the VM as soon as it is launched, before the image answers. The
   * start fails with what it throws, and leaves the VM to it.
   *
   * @internal `plexus mcp`'s, which stops what it launched as it closes.
   */
  onLaunch?: (vm: LaunchedVm) => void;
  /**
   * Whether the VM is being ended by who was told of it: the start then
   * fails once it is gone, though no process list ever showed it.
   *
   * @internal `plexus mcp`'s, as it closes.
   */
  givenUp?: () => boolean;
}

/**
 * A VM a start launched, and the image it was launched on.
 *
 * @internal
 */
export interface LaunchedVm extends StartedVm {
  pid: number;
  /** Whether the image is one that every stop deletes. */
  disposable: boolean;
  /** What tells the image from one made since under its name. */
  imageIdentity: string;
}

export interface StopOptions {
  /**
   * Have the image save itself and quit, through its MCP server. Unless
   * given, it is asked to quit without saving, and killed if it does not.
   */
  save?: boolean;
  /**
   * Delete the image once stopped, running or not, as a stop deletes a
   * disposable one: only if it is still the one the stop found.
   *
   * @internal `plexus mcp`'s, for a delete of an image that may run.
   */
  delete?: boolean;
  /**
   * Kill the VMs without asking the image to quit, given these grace periods
   * rather than the usual ones.
   *
   * @internal `plexus mcp`'s, which has little time to stop what it launched
   * as it closes.
   */
  kill?: Partial<KillGrace>;
  /**
   * Stop this VM of a disposable image and no other, and delete the image
   * only if it is still the one the VM was launched on and nothing runs it.
   *
   * @internal `plexus mcp`'s, whose image another session may have replaced
   * or started again by the time it closes.
   */
  launched?: LaunchedVm;
}

/** The library reads no environment: what the command takes from it, a program passes here. */
export interface ImagesOptions {
  /** `~/.plexus` unless given; `plexusHome()` is where the `plexus` command keeps them. */
  home?: string;
  /**
   * @deprecated Ignored: PLexus makes and runs its images without Pharo
   * Launcher.
   */
  launcherDir?: string;
  /**
   * A name prefix, without dashes: image `dev` is the directory `<scope>-dev`.
   * Without one, an image is named by its directory, so `shop-dev` is image
   * `dev` of scope `shop`, and every image in the store is reached.
   */
  scope?: string;
  /**
   * Enroll the images handled in OpenTelemetry: an image made without a
   * script loads MCP's `Telemetry` group as well, and an image started
   * switches its MCP server to the OpenTelemetry backend when it has one.
   * Off unless given.
   */
  telemetry?: boolean;
}

/** A tool an image lists, as the protocol sends it. */
export interface ImageTool {
  name: string;
  description?: string;
  inputSchema: { type: "object"; properties?: Record<string, unknown>; required?: string[]; [key: string]: unknown };
  [key: string]: unknown;
}

/** An image tool's answer, as the protocol sends it. */
export interface ImageToolResult {
  content: Array<{ type: string; [key: string]: unknown }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  [key: string]: unknown;
}
