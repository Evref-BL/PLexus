/**
 * The answers of the image tools, as plain text for a model: what happened,
 * then what an agent acts on, in the layout MCP's own tools write, and no
 * more. A list record says only what tells it from what is usual: the Pharo
 * version, the template when it is not that version's usual one, MCP when it
 * is not the pinned release; a warning that would repeat for several images
 * is said once, naming them. `plexus mcp` extends an answer before rendering
 * it.
 */
import { defaultPharoMcpVersion } from "../config/pharoMcpVersion.js";
import { listTools } from "../forward/index.js";
import { forwardError, isForwardError } from "../forward/jsonRpc.js";
import { endpointOf } from "../images/endpoint.js";
import type { CheckoutGaps } from "../checkoutState.js";
import type { CrashReport } from "../images/crashReport.js";
import { crashEndedOn, type ImageEnd } from "../images/end.js";
import type { StartResult } from "../images/start.js";
import type { Endpoint, ImageInfo, ImageSession, ImageState, ImageTelemetry, ImageTool, Template } from "../types.js";
import * as texts from "./texts.js";

export * as texts from "./texts.js";

/** A field, or a pair of a record: its key, then its value as it reads. */
type Pair = [key: string, value: string];

/** One line of a list: what tells it from the others, bare, then all its pairs. */
interface ToolRecord {
  name: string;
  pairs: Pair[];
}

/**
 * An answer before it is text. `render` writes it as: the summary; one
 * `Warning:` line per warning; one `key: value` line per field; each list
 * with records, a `label:` line and then one record per line; and each group,
 * a `label:` line and then its lines as they are.
 */
export interface ToolAnswer {
  /** What happened, in one line; it may hold several sentences. */
  summary: string;
  warnings: string[];
  fields: Pair[];
  lists?: Array<{ label: string; records: ToolRecord[] }>;
  /** Lines under a label, each said as it is: names that may hold commas. */
  groups?: Array<{ label: string; lines: string[] }>;
}

export function render(answer: ToolAnswer): string {
  const lines = [answer.summary];
  for (const warning of answer.warnings) {
    lines.push(`Warning: ${warning}`);
  }
  for (const [key, value] of answer.fields) {
    lines.push(`${key}: ${value}`);
  }
  for (const list of answer.lists ?? []) {
    if (list.records.length > 0) {
      lines.push(`${list.label}:`, ...list.records.map(recordLine));
    }
  }
  for (const group of answer.groups ?? []) {
    lines.push(`${group.label}:`, ...group.lines.map((line) => `  ${line}`));
  }
  return lines.join("\n");
}

function recordLine(record: ToolRecord): string {
  return `  ${[record.name, ...record.pairs.map(pairText)].join(" ")}`;
}

function pairText([key, value]: Pair): string {
  return `${key}=${inlineValue(value)}`;
}

/**
 * A value holding whitespace is quoted, so that where it ends is never a
 * guess; any other value, a quote in it or not, reads as it is.
 */
function inlineValue(value: string): string {
  return /\s/.test(value) ? `"${value.replace(/["\\]/g, "\\$&")}"` : value;
}

// The facts of an image.

/** The script every start files in, for an image that has one. */
function everyStartScript(row: Pick<ImageInfo, "mcp">): string | undefined {
  return row.mcp?.source === "script" && row.mcp.everyStart ? row.mcp.script : undefined;
}

/** Said of an image pinned to an MCP other than the one images are created with now, or that kept an older one from the image it was copied from. */
export function olderMcp(row: Pick<ImageInfo, "name" | "mcp">): string | undefined {
  const version = olderPin(row);
  if (version !== undefined) {
    return texts.olderMcp([row.name], version, defaultPharoMcpVersion);
  }
  const kept = keptOlder(row);
  return kept === undefined ? undefined : texts.keptOlderMcp([row.name], kept, defaultPharoMcpVersion);
}

function olderPin(row: Pick<ImageInfo, "mcp">): string | undefined {
  return row.mcp?.source === "pin" && row.mcp.version !== defaultPharoMcpVersion ? row.mcp.version : undefined;
}

/** The MCP a copy kept, as its record says it, when it is not the pin, as for a pinned image, or does not say: `unknown` then. */
function keptOlder(row: Pick<ImageInfo, "mcp">): string | undefined {
  if (row.mcp?.source !== "image") {
    return undefined;
  }
  return row.mcp.version === defaultPharoMcpVersion ? undefined : (row.mcp.version ?? "unknown");
}

/** One warning per problem that keeps images from taking calls, naming every image it keeps, in record order. */
function unreachableWarnings(rows: readonly ImageInfo[]): string[] {
  const byProblem = new Map<string, ImageInfo[]>();
  for (const row of rows.filter((each) => each.state === "unreachable")) {
    const problem = row.endpointProblem ?? "it wrote no endpoint";
    byProblem.set(problem, [...(byProblem.get(problem) ?? []), row]);
  }
  return [...byProblem].map(([problem, held]) =>
    held.length === 1 ? texts.takesNoCalls(held[0]!.name, held[0]!.pids, problem) : texts.takeNoCalls(held, problem),
  );
}

/** One warning naming the images whose create ended before it was done, if any. */
function unfinishedWarnings(rows: readonly ImageInfo[]): string[] {
  const names = rows.filter((row) => row.state === "unfinished").map((row) => row.name);
  return names.length === 0 ? [] : [texts.unfinished(names)];
}

/** One warning per older MCP release, pinned or kept from the image copied, naming every image that holds it, in record order. */
function olderMcpWarnings(rows: readonly ImageInfo[]): string[] {
  const pinned = new Map<string, string[]>();
  const kept = new Map<string, string[]>();
  for (const row of rows) {
    const version = olderPin(row);
    if (version !== undefined) {
      pinned.set(version, [...(pinned.get(version) ?? []), row.name]);
    }
    const keptVersion = keptOlder(row);
    if (keptVersion !== undefined) {
      kept.set(keptVersion, [...(kept.get(keptVersion) ?? []), row.name]);
    }
  }
  return [
    ...[...pinned].map(([version, names]) => texts.olderMcp(names, version, defaultPharoMcpVersion)),
    ...[...kept].map(([version, names]) => texts.keptOlderMcp(names, version, defaultPharoMcpVersion)),
  ];
}

/** Whether a template is the one images of its Pharo version are usually made from: `Pharo 14.0 - 64bit`, with or without what follows in parentheses. */
function usualTemplate(row: Pick<ImageInfo, "template" | "pharoVersion">): boolean {
  if (row.template === undefined || row.pharoVersion === undefined) {
    return false;
  }
  const prefix = `Pharo ${row.pharoVersion} - 64bit`;
  return row.template === prefix || (row.template.startsWith(`${prefix} (`) && row.template.endsWith(")"));
}

/** MCP as a record says it: the version of a pin other than the current one, `script` for a script, `kept` and its version for a copy's other than the current one, nothing for the current pin. */
function mcpOfRecord(row: Pick<ImageInfo, "mcp">): string | undefined {
  if (row.mcp === undefined) {
    return undefined;
  }
  if (row.mcp.source === "image") {
    return row.mcp.version === defaultPharoMcpVersion ? undefined : `kept ${row.mcp.version ?? "unknown"}`;
  }
  return row.mcp.source === "script" ? "script" : olderPin(row);
}

/**
 * What an answer says of telemetry, when the PLexus answering enrolls images
 * in OpenTelemetry (`enrolled`): `telemetry: on` for an image whose server
 * records its calls through OpenTelemetry, said otherwise when PLexus's
 * settings send them to no OTLP endpoint (`endpointNamed` false), or
 * a warning saying why the image does not record them. Nothing otherwise,
 * nor when nothing said.
 */
export interface Enrollment {
  enrolled?: boolean;
  endpointNamed?: boolean;
}

/** Who an answer about images is for: `session` is the id of the session that asks, which tells its images from another's. */
export interface Asker extends Enrollment {
  session?: string;
}

function telemetrySaid(
  row: Pick<ImageInfo, "name" | "mcp"> & { telemetry?: ImageTelemetry },
  { enrolled, endpointNamed }: Enrollment,
): { fields: Pair[]; warnings: string[] } {
  const telemetry = row.telemetry;
  if (!enrolled || telemetry === undefined) {
    return { fields: [], warnings: [] };
  }
  return telemetry.on
    ? { fields: [["telemetry", endpointNamed === false ? texts.recordedNotSent() : "on"]], warnings: [] }
    : { fields: [], warnings: [texts.recordsNothing(row.name, telemetry, row.mcp?.source)] };
}

function warningsOf(row: ImageInfo): string[] {
  return [...unreachableWarnings([row]), ...olderMcpWarnings([row])];
}

// The answers.

export function templates(listed: readonly Template[]): ToolAnswer {
  if (listed.length === 0) {
    return { summary: texts.noTemplates(), warnings: [], fields: [] };
  }
  const groups: Array<{ label: string; lines: string[] }> = [];
  for (const template of listed) {
    const group = groups.find((each) => each.label === template.category);
    if (group === undefined) {
      groups.push({ label: template.category, lines: [template.name] });
    } else {
      group.lines.push(template.name);
    }
  }
  return {
    summary: texts.templatesSummary(listed.length, groups.length),
    warnings: [],
    fields: [],
    groups,
  };
}

/** The order the states are listed in: those that take calls, or would, first. */
const listedStates: readonly ImageState[] = ["running", "unreachable", "starting", "creating", "unfinished", "stopped"];

/** The images of every scope: the scope of each of another scope than this one, and how many scopes there are. */
interface EveryScope {
  scopeOf: ReadonlyMap<ImageInfo, string>;
  scopes: number;
}

/**
 * Every image, one short record each under its state, running ones first;
 * enrolled, `telemetry=off` on each known not to record its calls, which
 * naming it says the reason of. `session` says whether the session that asks
 * used it, or another that still runs. Of every scope, an image of another scope
 * says its scope, and only this scope's are warned of: the others are not
 * this session's to act on.
 */
export function list(rows: readonly ImageInfo[], asker: Asker = {}, everyScope?: EveryScope): ToolAnswer {
  if (rows.length === 0) {
    return { summary: texts.noImages(), warnings: [], fields: [] };
  }
  const own = rows.filter((row) => !everyScope?.scopeOf.has(row));
  const unsent =
    asker.enrolled && asker.endpointNamed === false && own.some((row) => row.telemetry?.on === true);
  const running = rows.filter((row) => row.state === "running" || row.state === "unreachable").length;
  return {
    summary:
      everyScope === undefined
        ? texts.imagesSummary(rows.length, running)
        : texts.everyScopeSummary(rows.length, everyScope.scopes, running, own.length < rows.length),
    warnings: [
      ...unreachableWarnings(own),
      ...unfinishedWarnings(own),
      ...olderMcpWarnings(own),
      ...(unsent ? [texts.recordedNowhereToSend()] : []),
    ],
    fields: [],
    lists: listedStates.map((state) => ({
      label: state,
      records: rows
        .filter((row) => row.state === state)
        .map((row) => ({ name: row.name, pairs: [...known("scope", everyScope?.scopeOf.get(row)), ...recordPairs(row, asker)] })),
    })),
  };
}

function recordPairs(row: ImageInfo, { enrolled, session }: Asker): Pair[] {
  return [
    ...known("pharo", row.pharoVersion),
    ...known("template", usualTemplate(row) ? undefined : row.template),
    ...known("mcp", mcpOfRecord(row)),
    ...known("session", whoseImage(row, session)),
    ...(row.display === "interactive" ? [["display", "interactive"] as Pair] : []),
    ...(row.disposable === true ? [["disposable", "true"] as Pair] : []),
    ...known("telemetry", enrolled && row.telemetry?.on === false ? "off" : undefined),
    ...known("used", usedDay(row)),
    ...known("size", imageSize(row)),
  ];
}

/** The day a stopped image was last used, which tells a stale one; a running image is in use. */
function usedDay(row: ImageInfo): string | undefined {
  return row.state === "stopped" ? row.lastUsed?.slice(0, 10) : undefined;
}

/** The size of a stopped image's image file, in megabytes: what deleting it would free, at the least. */
function imageSize(row: ImageInfo): string | undefined {
  return row.state === "stopped" && row.imageBytes !== undefined ? `${Math.round(row.imageBytes / 1_000_000)}MB` : undefined;
}

/** One image, named: only here with its path, and its script when it has one. */
export function image(row: ImageInfo, asker: Asker = {}): ToolAnswer {
  const summaries: Record<ImageState, string> = {
    creating: texts.imageCreating(row.name),
    unfinished: texts.neverFinished(row.name),
    stopped: texts.imageStopped(row.name),
    starting: texts.imageStarting(row.name),
    running: texts.imageRunning(row.name, row.display === "interactive"),
    // The warning says why it takes no calls.
    unreachable: texts.imageRunning(row.name, row.display === "interactive"),
  };
  const telemetry = telemetrySaid(row, asker);
  return {
    summary: summaries[row.state],
    warnings: [...warningsOf(row), ...telemetry.warnings],
    fields: [
      ...known("pharo", row.pharoVersion),
      ...known("template", row.template),
      ...known("from", row.from),
      ...known(
        "mcp",
        row.mcp === undefined
          ? undefined
          : row.mcp.source === "pin"
            ? row.mcp.version
            : row.mcp.source === "script"
              ? `script ${row.mcp.script}`
              : `${row.mcp.version ?? "unknown"}, kept from the image copied`,
      ),
      ...known("every start", everyStartScript(row)),
      ...(row.disposable === true ? [["disposable", "true"] as Pair] : []),
      ...telemetry.fields,
      ...known("used", usedDay(row)),
      ...known("size", imageSize(row)),
      ["path", row.path],
    ],
    ...(row.sessions === undefined
      ? {}
      : { groups: [{ label: "sessions", lines: sessionLines(row.sessions, asker) }] }),
  };
}

/** How many of an image's sessions its own answer says, the latest, beside those it always says. */
const sessionsSaid = 5;

/** The sessions of an image, always with the one that asks, those that still run and the one that created it. */
function sessionLines(sessions: readonly ImageSession[], asker: Asker): string[] {
  const always = sessions.filter((each) => each.id === asker.session || each.pid !== undefined || each.created);
  const others = sessions.filter((each) => !always.includes(each));
  const said = new Set([...always, ...others.slice(0, Math.max(0, sessionsSaid - always.length))]);
  return [
    ...sessions.filter((each) => said.has(each)).map((each) => sessionLine(each, asker)),
    ...(said.size === sessions.length ? [] : [texts.moreSessions(sessions.length - said.size)]),
  ];
}

/** `this` when the session that asks used the image, `another` when another that still runs did. */
function whoseImage(row: ImageInfo, session: string | undefined): string | undefined {
  const own = row.sessions?.some((each) => each.id === session) === true;
  const other = otherSession(row, session) !== undefined;
  return own ? (other ? "this and another" : "this") : other ? "another" : undefined;
}

/** The latest other session to use the image that still runs. */
function otherSession(row: ImageInfo | undefined, session: string | undefined): ImageSession | undefined {
  return row?.sessions?.find((each) => each.id !== session && each.pid !== undefined);
}

function sessionLine(session: ImageSession, asker: Asker): string {
  return texts.sessionUse({
    who: session.id === asker.session ? undefined : `${session.host?.name ?? "unknown host"} ${session.id}`,
    did: session.created ? "created" : session.started ? "started" : undefined,
    ended: session.id !== asker.session && session.pid === undefined,
    last: timeAgo(session.lastUsed),
  });
}

/** What a start that found the image running says of the sessions that use it, `row` being the image before it. */
export function othersUse(row: ImageInfo | undefined, { session }: Asker): string[] {
  const other = otherSession(row, session);
  if (other !== undefined) {
    return [texts.anotherUses(other.host?.name, timeAgo(other.lastUsed))];
  }
  const own = row?.sessions?.find((each) => each.id === session);
  return own?.created || own?.started ? [] : [texts.notStartedHere()];
}

/** How long ago, for what happened today; its day, for what is older. */
function timeAgo(time: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(time)) / 60_000);
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : minutes < 24 * 60 ? `${Math.floor(minutes / 60)} h ago` : time.slice(0, 10);
}

/**
 * `how.template` is the template the create used, said when the call named
 * another or none; `how.started` that a start follows, which says the rest.
 */
export function created(
  result: Pick<ImageInfo, "name" | "mcp" | "telemetry" | "disposable" | "template" | "from"> & {
    olderBuild?: string;
    sourceRunning?: true;
    repositories?: { elsewhere: number; missing: number };
  },
  enrollment: Enrollment = {},
  how: { template?: string; started?: boolean } = {},
): ToolAnswer {
  const said = telemetrySaid(result, enrollment);
  return {
    summary: texts.created(result.name, {
      ...(result.mcp?.source === "script"
        ? { script: result.mcp.script, everyStart: result.mcp.everyStart === true }
        : {}),
      ...(how.template === undefined || result.from !== undefined ? {} : { template: how.template }),
      ...(result.from === undefined ? {} : { from: result.from }),
      ...(result.mcp?.source === "image" ? { keptMcp: result.mcp.version ?? "unknown" } : {}),
      ...(result.from !== undefined && result.mcp?.source === "pin" ? { loadedMcp: result.mcp.version } : {}),
      ...(how.started === true ? { started: true } : {}),
      ...(result.disposable === true ? { disposable: true } : {}),
    }) + (result.repositories === undefined ? "" : texts.keptRepositories(result.repositories)),
    fields: said.fields,
    warnings: [
      ...(result.sourceRunning === true && result.from !== undefined ? [texts.copiedWhileRunning(result.from)] : []),
      ...(keptOlder(result) === undefined ? [] : [texts.keptOlderMcp([result.name], keptOlder(result)!, defaultPharoMcpVersion)]),
      ...(result.olderBuild === undefined ? [] : [texts.olderBuild(result.name, result.template, result.olderBuild)]),
      ...said.warnings,
    ],
  };
}

/** Two answers to one call, in turn, with what both say said once. */
export function both(first: ToolAnswer, second: ToolAnswer): ToolAnswer {
  const fields = [...first.fields];
  for (const field of second.fields) {
    if (!fields.some(([key, value]) => key === field[0] && value === field[1])) {
      fields.push(field);
    }
  }
  return {
    summary: `${first.summary} ${second.summary}`,
    warnings: [...new Set([...first.warnings, ...second.warnings])],
    fields,
    groups: [...(first.groups ?? []), ...(second.groups ?? [])],
  };
}

/** The lines of what an image answered. */
function linesOf(said: string): string[] {
  return said.trim().split(/\r\n|\n|\r/);
}

/** Why an image refused, in one line. */
function firstLine(said: string): string {
  return linesOf(said)[0]!.trim() || "the image gave no reason.";
}

/** An attach that failed: the name asked for, and what the image answered. */
export interface AttachRefusal {
  name: string;
  said: string;
}

/**
 * What an image answered when it attached the project's checkout: its first
 * line and its warnings. Attached under its directory's name, `refusal` is
 * the one of its repository's. `gaps` is what of the checkout the image does
 * not fit.
 */
export function projectAttached(said: string, more: { refusal?: AttachRefusal; gaps?: CheckoutGaps } = {}): ToolAnswer {
  const [first = "", ...rest] = linesOf(said).map((line) => line.trim());
  return {
    summary: first,
    warnings: [
      ...(more.refusal === undefined ? [] : [texts.attachedUnderDirectoryName(more.refusal.name, firstLine(more.refusal.said))]),
      ...(more.gaps?.sparse === undefined ? [] : [texts.sparseCheckout(more.gaps.sparse)]),
      ...(more.gaps?.otherCommit === undefined ? [] : [texts.otherCommit(more.gaps.otherCommit)]),
      ...rest.filter((line) => line.startsWith("Warning: ")).map((line) => line.slice("Warning: ".length)),
    ],
    fields: [],
  };
}

/**
 * Why the project's checkout at `root` is not attached: a reason of one line
 * in the summary, and any other whole under the name it was given for, as it
 * may say what to run. The refusal of the directory's name is left out when
 * it is that of the repository's with the other name.
 */
export function projectNotAttached(root: string, refusal: AttachRefusal, retried?: AttachRefusal): ToolAnswer {
  const refusals = retried === undefined || sameReason(refusal, retried) ? [refusal] : [refusal, retried];
  if (refusals.length === 1 && linesOf(refusal.said).length === 1) {
    return { summary: texts.projectNotAttached(root, firstLine(refusal.said)), warnings: [], fields: [] };
  }
  return {
    summary: texts.projectNotAttached(root),
    warnings: [],
    fields: [],
    groups: refusals.map(({ name, said }) => ({ label: texts.attachAnswer(name), lines: linesOf(said) })),
  };
}

/**
 * Whether the second refusal is the first with the other name in some places
 * where the first has its own: not in all, as the checkout's path, or the
 * image's words, may hold either name too.
 */
function sameReason(first: AttachRefusal, second: AttachRefusal): boolean {
  const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  const eitherName = `(?:${literal(first.name)}|${literal(second.name)})`;
  return new RegExp(`^${first.said.split(first.name).map(literal).join(eitherName)}$`).test(second.said);
}

/**
 * A start, or an image that was already running. `row`, the image as listed
 * before or after the start, which changes neither, adds the script every
 * start files in and the older-MCP warning; the pids, the endpoint and the
 * time taken are not said. Enrolled, it says whether the image records its
 * calls.
 */
export function started(
  result: Pick<StartResult, "name" | "display" | "telemetry" | "alreadyRunning" | "startedAgain" | "vmCrashes">,
  row?: ImageInfo,
  enrollment: Enrollment = {},
): ToolAnswer {
  const older = row === undefined ? undefined : olderMcp(row);
  const everyStart = row === undefined ? undefined : everyStartScript(row);
  const telemetry = telemetrySaid({ name: result.name, ...(row?.mcp === undefined ? {} : { mcp: row.mcp }), ...(result.telemetry === undefined ? {} : { telemetry: result.telemetry }) }, enrollment);
  return {
    summary: result.alreadyRunning
      ? texts.alreadyRunning(result.name, result.display === "interactive")
      : texts.started(result.name, {
          interactive: result.display === "interactive",
          ...(everyStart === undefined ? {} : { everyStart }),
        }),
    warnings: [
      ...(result.startedAgain ? [result.vmCrashes === undefined ? texts.startedAgain() : texts.vmCrashedAtStart(result.vmCrashes)] : []),
      ...(older === undefined ? [] : [older]),
      ...telemetry.warnings,
    ],
    fields: telemetry.fields,
  };
}

export function stopped(result: {
  name: string;
  killed: readonly number[];
  quit?: boolean;
  saved?: boolean;
  deleted?: boolean;
}): ToolAnswer {
  const ran = result.quit === true || result.killed.length > 0;
  return {
    summary: result.saved
      ? texts.savedAndStopped(result.name)
      : result.deleted === true
        ? texts.stoppedDisposable(result.name, ran)
        : ran
          ? texts.stopped(result.name)
          : texts.wasNotRunning(result.name),
    warnings: [],
    fields: [],
  };
}

export function deleted(result: { name: string }): ToolAnswer {
  return { summary: texts.deleted(result.name), warnings: [], fields: [] };
}

export function deletedInScope(result: { name: string }, scope: string): ToolAnswer {
  return { summary: texts.deletedInScope(result.name, scope), warnings: [], fields: [] };
}

export function stoppedAndDeleted(name: string): ToolAnswer {
  return { summary: texts.stoppedAndDeleted(name), warnings: [], fields: [] };
}

/** A stop or a delete of several images: what each did, then why any was not done. */
export function several(done: readonly ToolAnswer[], refusals: readonly string[]): ToolAnswer {
  return {
    summary: done.map((answer) => answer.summary).join(" "),
    warnings: [...done.flatMap((answer) => answer.warnings), ...refusals],
    fields: [],
  };
}

function known(key: string, value: string | undefined): Pair[] {
  return value === undefined ? [] : [[key, value]];
}

/** The answer, with one more sentence after what happened. */
export function withSentence(answer: ToolAnswer, sentence: string): ToolAnswer {
  return { ...answer, summary: `${answer.summary} ${sentence}` };
}

/**
 * What `image_call` says of an image's tools: each with its arguments' names,
 * those it can do without last and marked `?`, and what it does.
 */
export function imageToolsListed(image: string, tools: ReadonlyArray<Pick<ImageTool, "name" | "description" | "inputSchema">>): ToolAnswer {
  return {
    ...said(texts.imageToolsListed(image, tools.length)),
    ...(tools.length === 0 ? {} : { groups: [{ label: "Tools", lines: tools.map(toolLine) }] }),
  };
}

function toolLine({ name, description, inputSchema }: Pick<ImageTool, "name" | "description" | "inputSchema">): string {
  const required = inputSchema.required ?? [];
  const optional = Object.keys(inputSchema.properties ?? {}).filter((each) => !required.includes(each));
  const args = [...required, ...optional.map((each) => `${each}?`)];
  // Its first sentence: image_call with the tool gives the whole.
  const does = (description ?? "").trim().split(/(?<=[.!?])\s|\n/)[0];
  return `${name}(${args.join(", ")})${does === "" ? "" : `: ${does}`}`;
}

/** What `image_call` says of one tool: all its description, and its schema as the image lists it. */
export function imageToolTaken(image: string, tool: Pick<ImageTool, "name" | "description" | "inputSchema">): ToolAnswer {
  return {
    ...said(texts.imageToolTaken(image, tool.name)),
    groups: [
      ...(tool.description === undefined ? [] : [{ label: "Description", lines: tool.description.split("\n") }]),
      { label: "Input schema", lines: [JSON.stringify(tool.inputSchema)] },
    ],
  };
}

function said(summary: string, warnings: string[] = []): ToolAnswer {
  return { summary, warnings, fields: [] };
}

// A forwarded call that failed.

/** The JSON-RPC code of a method the server does not know. */
const methodNotFound = -32601;

/**
 * How long the listing of an image that has just answered waits on each of
 * its two requests: one the image is too busy to give in that time is not
 * worth delaying its refusal for.
 */
export const listingWaitMs = 5_000;

/**
 * What a forwarded call that failed did to the image, from `callTool`'s
 * error, or nothing for a call its caller cancelled, which is answered
 * nothing. An answer the image gave passes as it is. `rowOf` is asked for the
 * image as listed only when the text depends on it: whether it still runs, or
 * which MCP it holds. A `rowOf` that rejects leaves both unknown. A tool the
 * image answers it does not have is answered with the one it lists that the
 * call most likely meant: `listToolsAt` lists them at the image's endpoint,
 * asking the image itself unless given, and a listing that fails names none.
 * An image that no longer runs is answered with what `endOf` knows of its
 * end: the error it quit on, its VM's crash, or how its VM ended.
 */
export async function callFailed(
  image: string,
  tool: string,
  error: unknown,
  rowOf: () => Promise<ImageInfo | undefined>,
  listToolsAt: (endpoint: Endpoint) => Promise<ReadonlyArray<{ name: string }>> = (endpoint) =>
    listTools(endpoint, { timeoutMs: listingWaitMs }),
  endOf: () => Promise<ImageEnd> = async () => ({}),
): Promise<ToolAnswer | undefined> {
  const failure = isForwardError(error)
    ? error
    : forwardError(new Error(error instanceof Error ? error.message : String(error)), { kind: "other" });
  if (failure.kind === "cancelled") {
    return undefined;
  }
  if (failure.kind === "answered" && failure.rpcCode !== methodNotFound) {
    return said(failure.message);
  }

  const row = await rowOf().catch(() => undefined);
  if (failure.kind === "answered") {
    return noSuchTool(image, tool, row, await listedNames(row, listToolsAt));
  }
  if (row === undefined) {
    return said(texts.didNotAnswer(image, tool, withoutFinalPeriod(failure.message)));
  }
  if (!row.running) {
    return stoppedBeforeAnswering(image, tool, await endOf().catch(() => ({})));
  }
  switch (failure.kind) {
    case "no-handshake":
      return said(texts.noHandshake(image, tool, secondsOf(failure.waitedMs)));
    case "timeout":
      return said(texts.callTimedOut(image, tool, secondsOf(failure.waitedMs)));
    case "refused":
      return said(texts.connectionRefused(image, tool));
    case "closed":
      return said(texts.connectionClosed(image, tool));
    default:
      return said(texts.didNotAnswerRunning(image, tool, withoutFinalPeriod(failure.message)));
  }
}

/**
 * An image that stopped during a call, with the one cause that is known: the
 * crash its VM ended on, else the error it quit on, else how its VM ended. A
 * report of an exception the VM may have outlived is given as what the VM
 * reported while the call ran, and not as the cause.
 */
function stoppedBeforeAnswering(image: string, tool: string, end: ImageEnd): ToolAnswer {
  const { error, crash, vmError, vm } = end;
  const cause = crash?.cause;
  const crashed = crashEndedOn(end);
  if (crashed !== undefined) {
    return {
      ...said(texts.vmCrashed(image, tool, crashed.cause, crashed.file, vmError)),
      groups: crashGroups(crashed.cause),
    };
  }
  if (error !== undefined) {
    return {
      ...said(texts.quitOnError(image, tool, withoutFinalPeriod(error.error))),
      ...(error.frames.length === 0
        ? {}
        : { groups: [{ label: texts.loggedStack(error.frames.length, error.more), lines: error.frames }] }),
    };
  }
  const known = [
    ...(vmError === undefined ? [] : [texts.vmFoundError(withoutFinalPeriod(vmError))]),
    ...(vm === undefined ? [] : [texts.vmEnded(vm)]),
    ...(crash === undefined ? [] : [cause === undefined ? texts.unreadCrashReport(crash.file) : texts.reportedException(cause, crash.file)]),
  ];
  return {
    ...said(texts.stoppedBeforeAnswering(image, tool, known)),
    ...(cause === undefined ? {} : { groups: crashGroups(cause) }),
  };
}

function crashGroups(cause: NonNullable<CrashReport["cause"]>): NonNullable<ToolAnswer["groups"]> {
  return [
    ...(cause.cFrames.length === 0 ? [] : [{ label: texts.cStack, lines: cause.cFrames }]),
    ...(cause.smalltalkFrames.length === 0
      ? []
      : [{ label: texts.smalltalkStack(cause.smalltalkFrames.length, cause.moreSmalltalkFrames), lines: cause.smalltalkFrames }]),
  ];
}

function noSuchTool(
  image: string,
  tool: string,
  row: ImageInfo | undefined,
  listed: readonly string[],
): ToolAnswer {
  const older = row === undefined ? undefined : olderMcp(row);
  return said(texts.noSuchTool(image, tool, meantTool(tool, listed)), older === undefined ? [] : [older]);
}

/** The names of the tools the image lists now, or none when it cannot be asked or does not answer. */
async function listedNames(
  row: ImageInfo | undefined,
  listToolsAt: (endpoint: Endpoint) => Promise<ReadonlyArray<{ name: string }>>,
): Promise<string[]> {
  if (row === undefined) {
    return [];
  }
  try {
    return (await listToolsAt(endpointOf(row))).map((each) => each.name);
  } catch {
    return [];
  }
}

/**
 * The listed tool an agent asking for `tool` means: the one listed name that
 * is the asked one with whole words put before it, or that the asked one is
 * with words put before it, as `image_evaluate` is `evaluate`. Several such names, or a listing that holds the asked name, which
 * the image has just denied having, name none.
 */
export function meantTool(tool: string, listed: readonly string[]): string | undefined {
  if (listed.includes(tool)) {
    return undefined;
  }
  const fits = listed.filter((name) => endsWithWords(name, tool) || endsWithWords(tool, name));
  return fits.length === 1 ? fits[0] : undefined;
}

function endsWithWords(name: string, last: string): boolean {
  return name.endsWith(`_${last}`);
}

function secondsOf(waitedMs: number | undefined): number {
  return Math.round((waitedMs ?? 0) / 1000);
}

function withoutFinalPeriod(message: string): string {
  return message.replace(/\.$/, "");
}

// Arguments.

interface PropertySchema {
  type?: string | string[];
  enum?: unknown[];
  items?: { type?: string };
}

/**
 * The arguments as the schema spells them, from the variations a model
 * sends for them: a value of an enum in another case, a boolean written as
 * `"true"` or `"false"`, an object written as JSON text, a list of one where
 * a string is taken. Anything else is left as it is, for `checkArguments` to
 * refuse.
 */
export function lenientArguments(
  tool: Pick<ImageTool, "inputSchema">,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const properties = (tool.inputSchema.properties ?? {}) as Record<string, PropertySchema>;
  const lenient = { ...args };
  for (const [name, value] of Object.entries(args)) {
    const property = properties[name];
    if (property === undefined) {
      continue;
    }
    const types = property.type === undefined ? [] : [property.type].flat();
    if (typeof value === "string" && Array.isArray(property.enum)) {
      const spelled = property.enum.find(
        (each) => typeof each === "string" && each.toLowerCase() === value.trim().toLowerCase(),
      );
      if (spelled !== undefined) {
        lenient[name] = spelled;
      }
    } else if (typeof value === "string" && types.includes("object")) {
      lenient[name] = objectIn(value) ?? value;
    } else if (typeof value === "string" && types.includes("boolean") && /^\s*(true|false)\s*$/i.test(value)) {
      lenient[name] = value.trim().toLowerCase() === "true";
    } else if (
      Array.isArray(value) &&
      value.length === 1 &&
      typeof value[0] === "string" &&
      types.includes("string") &&
      !types.includes("array")
    ) {
      lenient[name] = value[0];
    }
  }
  return lenient;
}

function objectIn(json: string): object | undefined {
  try {
    const value: unknown = JSON.parse(json);
    return jsonType(value) === "object" ? (value as object) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The refusal of a call whose arguments break the schema the tool
 * advertises, in MCP's words, or nothing for a call that keeps it: the
 * arguments it requires first, a required string holding only whitespace
 * being missing, then each value, then each argument the schema does not
 * accept when it accepts no other.
 */
export function checkArguments(
  tool: Pick<ImageTool, "name" | "inputSchema">,
  args: Record<string, unknown> | undefined,
): string | undefined {
  const given = args ?? {};
  const properties = (tool.inputSchema.properties ?? {}) as Record<string, PropertySchema>;
  const missing = (tool.inputSchema.required ?? []).filter((name) => isMissing(given[name], properties[name]));
  const violations = missing.map(texts.argumentRequired);

  for (const [name, property] of Object.entries(properties)) {
    const value = given[name];
    if (value !== undefined && !missing.includes(name)) {
      const violation = valueViolation(name, property, value);
      if (violation !== undefined) {
        violations.push(violation);
      }
    }
  }

  if (tool.inputSchema.additionalProperties === false) {
    const accepted = Object.keys(properties).sort();
    for (const name of Object.keys(given)) {
      if (!Object.hasOwn(properties, name)) {
        violations.push(texts.argumentNotAccepted(name, accepted));
      }
    }
  }

  return violations.length === 0 ? undefined : texts.invalidArguments(tool.name, violations);
}

/** Nothing given: no value, a blank string, or an empty list where a list is taken. */
function isMissing(value: unknown, property: PropertySchema | undefined): boolean {
  return (
    value === undefined ||
    (typeof value === "string" && value.trim() === "") ||
    (Array.isArray(value) && value.length === 0 && [property?.type].flat().includes("array"))
  );
}

// One sentence per argument: a value outside an enum is said with the values
// it allows, which names their type as well.
function valueViolation(name: string, property: PropertySchema, value: unknown): string | undefined {
  if (Array.isArray(property.enum) && !property.enum.includes(value)) {
    return texts.argumentNotOneOf(name, property.enum.map(jsonText), jsonText(value));
  }
  const types = property.type === undefined ? [] : [property.type].flat();
  if (types.length > 0 && !types.some((type) => hasType(value, type))) {
    return texts.argumentType(name, types, jsonType(value));
  }
  if (typeof value === "string" && value.trim() === "") {
    return texts.argumentBlank(name);
  }
  if (Array.isArray(value) && property.items?.type !== undefined) {
    const itemType = property.items.type;
    const wrong = value.find((item) => !hasType(item, itemType) || (typeof item === "string" && item.trim() === ""));
    if (wrong !== undefined) {
      return texts.argumentItem(name, itemType, jsonText(wrong));
    }
  }
  return undefined;
}

/** The JSON type a value is, as MCP names it. */
function jsonType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? "integer" : "number";
  }
  return typeof value;
}

function hasType(value: unknown, type: string): boolean {
  const actual = jsonType(value);
  return actual === type || (type === "number" && actual === "integer");
}

function jsonText(value: unknown): string {
  return JSON.stringify(value) ?? String(value);
}
