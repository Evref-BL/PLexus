/**
 * The sentences the image tools answer with, and the library's refusals that
 * name a tool to use. A tool is named by its MCP name, `image_start`, which
 * `plexus mcp` serves; the `plexus` CLI says which of its commands that is.
 *
 * Each is a function of names, pids and problems, so that the library, the
 * server and a test double say the same words.
 */

/** "a", "a and b", "a, b, and c". */
function andList(items: readonly string[]): string {
  if (items.length <= 2) {
    return items.join(" and ");
  }
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

function pidsText(pids: readonly number[]): string {
  return `${pids.length === 1 ? "pid" : "pids"} ${pids.join(", ")}`;
}

function vmsText(pids: readonly number[]): string {
  return pids.length === 1 ? "that VM" : "those VMs";
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

const startsAsSaved = "image_start then starts it as it was last saved.";

// Refusals of the library.

export function noSuchImage(name: string): string {
  return `There is no image ${name}. image_list names the images there are; image_create makes one.`;
}

/** Several names of one call that name no image, said once. */
export function noSuchImages(names: readonly string[]): string {
  return `There are no images ${andList(names)}. image_list names the images there are; image_create makes one.`;
}

/** Said, not ordered: the image may be another session's. */
export function imageExists(name: string): string {
  return `Image ${name} already exists: choose another name, or image_start it if it is yours.`;
}

export function deleteRunning(name: string, pids: readonly number[]): string {
  return `Image ${name} is running as ${pidsText(pids)}. Stop it with image_stop before deleting it.`;
}

/** The refusal of image_delete, which can stop the image itself: said, not ordered, since it may be another session's. */
export function deleteRunningUnlessStopped(name: string, pids: readonly number[]): string {
  return `Image ${name} is running${pids.length === 0 ? "" : ` as ${pidsText(pids)}`}, maybe for another session. Once its work is done, image_delete with stop: true stops it without saving, then deletes it.`;
}

/** The refusal of image_delete in another scope, which never stops the image: it is likely a live session's. */
export function deleteRunningInScope(name: string, scope: string): string {
  return `Image ${name} of scope ${scope} is running, likely for a session of that project, and is not stopped from another one. Once it is stopped, image_delete deletes it.`;
}

/** A start of an image whose MCP server already answers. */
export function alreadyRunning(name: string, interactive: boolean): string {
  return `Image ${name} was already running${interactive ? ", with its window open" : ""}.`;
}

/** Said of an image already running that this server neither created nor started. */
export function notStartedHere(): string {
  return "This session did not start it, so it may be another session's.";
}

/** A start that found the image running, and another live session using it. */
export function anotherUses(host: string | undefined, last: string): string {
  return `Another session${host === undefined ? "" : ` (${host})`} last used it ${last}.`;
}

/** One session that used an image: `who` names another than the one that asks. */
export function sessionUse(use: { who?: string; did?: "created" | "started"; ended: boolean; last: string }): string {
  return `${use.who ?? "this one"}: ${use.did === undefined ? "" : `${use.did} it, `}last used it ${use.last}${use.ended ? ", ended" : ""}`;
}

/** The sessions left out of an image's answer, which all ended. */
export function moreSessions(count: number): string {
  return `${count} more, ended`;
}

export function didNotStart(name: string, seconds: number, reachedScript: boolean): string {
  return `Image ${name} did not answer within ${seconds} s.${reachedScript ? "" : " Its VM never reached PLexus's start script."}`;
}

/** Said of a start, whatever came of it, whose first VM hung before it did anything of PLexus's. */
export function startedAgain(): string {
  return "Its first VM hung before it reached PLexus's start script: it was ended, and the image started once more.";
}

/** Said of a start, whatever came of it, whose first VMs crashed before they did anything of PLexus's. */
export function vmCrashedAtStart(crashes: number, script: "start script" | "script" = "start script"): string {
  return `Its VM crashed ${crashes === 1 ? "once" : `${crashes} times`} before it reached PLexus's ${script}, and the image was started again${crashes === 1 ? "" : " each time"}.`;
}

/** Said of a preparation whose VM was stopped before it did anything of PLexus's. */
export function neverReachedScript(): string {
  return "It never reached PLexus's script: an error as the image starts, or code that takes long to load, in your Pharo preferences for instance, can hold it there.";
}

/** The VM of a start ended before its server answered; `known` are the sentences that say what is known of its end. */
export function exitedDuringStart(name: string, reachedScript: boolean, known: readonly string[]): string {
  return [
    `Image ${name} exited during start.`,
    ...(reachedScript ? [] : ["Its VM never reached PLexus's start script."]),
    ...known,
  ].join(" ");
}

/** What the VM of a start reported of its crash; `vmError` is the error it found itself, if it did. */
export function crashReported(crash: { signal: string; date: string }, file: string, vmError?: string): string {
  return `Its VM crashed: it reported ${crash.signal}${vmError === undefined ? "" : `: ${vmError}`}, on ${crash.date}, in ${file}.`;
}

/** The image quit on `error`, which no handler took, before its server answered. */
export function quitDuringStart(error: string): string {
  return `It quit on an error no handler took: ${error}.`;
}

export function beingStarted(name: string, holder?: number): string {
  return `Image ${name} is being started${holder === undefined ? "" : ` by process ${holder}`}: image_list shows when it runs.`;
}

/** Another start held the image all the time this one had. */
export function startOutwaited(name: string, holder?: number): string {
  return `Image ${name} is being started${holder === undefined ? "" : ` by process ${holder}`}, which took longer than this start may. image_list shows when it runs.`;
}

export function stillBuilding(name: string, holder?: number): string {
  return `Image ${name} is still being created${holder === undefined ? "" : ` by process ${holder}`}; image_list shows it as creating until it is done.`;
}

export function neverFinished(name: string): string {
  return `Image ${name} was never finished: the create that made it ended before it was done. Delete it with image_delete and create it again with image_create.`;
}

/** Images whose create ended before it was done, in an image_list. */
export function unfinished(names: readonly string[]): string {
  return names.length === 1
    ? `Image ${names[0]} was never finished: image_delete removes it, and image_create makes it again.`
    : `Images ${andList(names)} were never finished: image_delete removes them, and image_create makes them again.`;
}

export function unknownTemplate(template: string): string {
  return `There is no template named ${template}. image_templates lists the templates there are.`;
}

/** A template of the catalog PLexus makes no image from, for `reason`. */
export function cannotUseTemplate(template: string, reason: string): string {
  return `No image can be made from template ${template}: ${reason}. image_templates lists the templates there are.`;
}

export function noStableTemplate(): string {
  return "The template list has no stable Pharo to create from: name a template. image_templates lists the templates there are.";
}

// Whether a call can reach an image.

export function notRunning(name: string): string {
  return `Image ${name} is not running. Start it with image_start; it starts as it was last saved.`;
}

export function starting(name: string, pids: readonly number[]): string {
  return `Image ${name} is starting as ${pidsText(pids)}: its MCP server does not answer yet. Call it again once image_list shows it running.`;
}

/**
 * A VM runs the image, and no call reaches it, for `problem`. What a stop
 * would do is said, not ordered: such a VM may be one a person started.
 */
export function takesNoCalls(name: string, pids: readonly number[], problem: string): string {
  return `Image ${name} runs as ${pidsText(pids)} but takes no calls: ${problem}. image_stop kills ${vmsText(pids)} without saving; ${startsAsSaved}`;
}

/** Several images that take no calls for the same `problem`, said once. */
export function takeNoCalls(images: ReadonlyArray<{ name: string; pids: readonly number[] }>, problem: string): string {
  const named = andList(images.map((each) => `${each.name} (${pidsText(each.pids)})`));
  return `Images ${named} run but take no calls: ${problem}. image_stop kills an image's VMs without saving; image_start then starts it as it was last saved.`;
}

export function severalAnswer(names: readonly string[]): string {
  return `Several images are running (${names.join(", ")}): name one with the image argument.`;
}

export function noneTakesCalls(names: readonly string[]): string {
  return `Images ${andList(names)} are running, but none takes calls: image_list says why.`;
}

/** No image runs; `stopped` names those image_start can start. */
export function noImageRunning(tool: string, stopped: readonly string[]): string {
  if (stopped.length === 0) {
    return `No image is running to take ${tool}, and there is none: image_create makes one.`;
  }
  const which = stopped.length <= 5 ? orList(stopped) : `one of the ${stopped.length} image_list names`;
  return `No image is running to take ${tool}. image_start starts ${which}; image_create makes another.`;
}

// What a forwarded call that failed did to the image.

/**
 * `meant`, a tool the image lists, is the one an agent asking for `tool` most
 * likely wants. `tool_search` is MCP's: its catalog tool, which MCP documents
 * as finding every tool a server registers, listed or not.
 */
export function noSuchTool(name: string, tool: string, meant?: string): string {
  return meant === undefined
    ? `Image ${name} answered that it has no tool ${tool}: tool_search finds the tools it has.`
    : `Image ${name} answered that it has no tool ${tool}, but it lists ${meant}: call that instead.`;
}

/** No image of those running, which a call naming none could go to, lists the tool; `meant` is the one listed tool an agent asking for it most likely wants. */
export function noImageHasTool(names: readonly string[], tool: string, meant?: { tool: string; image: string }): string {
  return meant === undefined
    ? `No running image (${names.join(", ")}) has a tool ${tool}: tool_search finds the tools an image has.`
    : `No running image (${names.join(", ")}) has a tool ${tool}, but ${meant.image} lists ${meant.tool}: call that instead.`;
}

const startAgain = "Start it with image_start; it starts as it was last saved.";

/** `known` are the sentences that say what is known of its end. */
export function stoppedBeforeAnswering(name: string, tool: string, known: readonly string[] = []): string {
  return [`Image ${name} stopped before answering ${tool}.`, ...known, startAgain].join(" ");
}

/** While the call ran, the image's VM crashed, and reported it in `file`; `vmError` is the error it found itself, if it did. */
export function vmCrashed(
  name: string,
  tool: string,
  crash: { signal: string; date: string },
  file: string,
  vmError?: string,
): string {
  const error = vmError === undefined ? "" : `: ${vmError}`;
  return `Image ${name} stopped before answering ${tool}: its VM crashed. It reported ${crash.signal}${error}, on ${crash.date}, in ${file}. ${startAgain}`;
}

/** The VM of an image that stopped had reported an exception while the call ran, which it may have outlived. */
export function reportedException(crash: { signal: string; date: string }, file: string): string {
  return `While the call ran, its VM reported ${crash.signal}, on ${crash.date}, in ${file}.`;
}

export function unreadCrashReport(file: string): string {
  return `While the call ran, its VM wrote a crash report whose cause cannot be read: ${file}.`;
}

export function vmFoundError(error: string): string {
  return `Its VM ended on an error of its own: ${error}.`;
}

/** Exit codes of Windows that are exceptions, by the name Windows gives them. */
const windowsExceptions: Record<number, string> = {
  0xc0000005: "access violation",
  0xc000001d: "illegal instruction",
  0xc0000094: "integer division by zero",
  0xc00000fd: "stack overflow",
  0xc0000374: "heap corruption",
  0xc0000409: "stack buffer overrun or fail-fast",
};

/** The codes the VM exits with, on Linux and macOS, when it is asked to end by a signal. */
const signalExits: Record<number, string> = { 129: "SIGHUP", 130: "SIGINT", 131: "SIGQUIT", 143: "SIGTERM" };

/** How the VM of an image that stopped ended, and no more: neither a code nor a signal says who caused it. */
export function vmEnded(end: { exitCode?: number; signal?: string }): string {
  if (end.exitCode === undefined) {
    return `Its VM was ended by ${end.signal}; who sent it is not known.`;
  }
  if (end.exitCode === 0) {
    return "Its VM exited with code 0, as when code in the image quits it.";
  }
  // Windows gives an exception as an exit code of 0xC0000000 and more.
  if (end.exitCode >= 0xc0000000 && end.exitCode < 0xd0000000) {
    const name = windowsExceptions[end.exitCode];
    return `Its VM ended on the Windows exception 0x${end.exitCode.toString(16).toUpperCase()}${name === undefined ? "" : `, ${name}`}.`;
  }
  const signal = signalExits[end.exitCode];
  return `Its VM exited with code ${end.exitCode}${signal === undefined ? "" : `, as it does on ${signal}`}.`;
}

export const cStack = "C stack, its first named frames";

/** The label of the `shown` frames of the active Smalltalk process of a VM that crashed, which has `more`. */
export function smalltalkStack(shown: number, more: boolean): string {
  return more ? `Smalltalk stack, its first ${plural(shown, "frame")}` : "Smalltalk stack";
}

/** While the call ran, the image quit on `error`, which no handler took. */
export function quitOnError(name: string, tool: string, error: string): string {
  return `Image ${name} quit before answering ${tool}, on an error no handler took: ${error}. ${startAgain}`;
}

/** The label of the `shown` frames of the stack of the error an image quit on, which has `more`. */
export function loggedStack(shown: number, more: boolean): string {
  return more ? `Stack, its first ${plural(shown, "frame")}` : "Stack";
}

export function noHandshake(name: string, tool: string, seconds: number): string {
  return `Image ${name} did not answer within ${seconds} s, so ${tool} was not sent. It still runs, and may be busy with an earlier call: image_stop kills it without saving, and ${startsAsSaved}`;
}

export function callTimedOut(name: string, tool: string, seconds: number): string {
  return `Image ${name} did not answer ${tool} within ${seconds} s, and still runs: it may still be working on the call. image_stop kills it without saving, and ${startsAsSaved}`;
}

export function connectionRefused(name: string, tool: string): string {
  return `Image ${name} runs, but refused the connection for ${tool}, so the call was not made.`;
}

export function connectionClosed(name: string, tool: string): string {
  return `Image ${name} closed the connection before answering ${tool}, and still runs: check whether the call took effect before making it again.`;
}

export function didNotAnswerRunning(name: string, tool: string, reason: string): string {
  return `Image ${name} did not answer ${tool}: ${reason}. It still runs.`;
}

export function didNotAnswer(name: string, tool: string, reason: string): string {
  return `Image ${name} did not answer ${tool}: ${reason}.`;
}

// The answers of the image tools.

export function templatesSummary(templates: number, categories: number): string {
  return `${plural(templates, "template")} in ${plural(categories, "category", "categories")}.`;
}

export function noTemplates(): string {
  return "No templates are listed.";
}

export function imagesSummary(images: number, running: number): string {
  return `${plural(images, "image")}, ${running === 0 ? "none" : running} running.`;
}

/** The images of every scope; `others` when some are of another scope than this one. */
export function everyScopeSummary(images: number, scopes: number, running: number, others: boolean): string {
  return `${plural(images, "image")} in ${plural(scopes, "scope")}, ${running === 0 ? "none" : running} running${others ? "; those of other scopes say their scope" : ""}.`;
}

export function noImageInAnyScope(name: string): string {
  return `No scope has an image ${name}.`;
}

export function noImages(): string {
  return "No image yet: image_templates lists the templates image_create makes one from.";
}

export function imageRunning(name: string, interactive: boolean): string {
  return `Image ${name} is running${interactive ? ", with its window open" : ""}.`;
}

export function imageStarting(name: string): string {
  return `Image ${name} is starting: its MCP server does not answer yet.`;
}

export function imageCreating(name: string): string {
  return `Image ${name} is being created.`;
}

export function imageStopped(name: string): string {
  return `Image ${name} is not running.`;
}

/** Images that hold an older MCP release than the one images are created with. */
export function olderMcp(names: readonly string[], version: string, current: string): string {
  return names.length === 1
    ? `Image ${names[0]} holds Pharo MCP ${version}, and images are created with ${current} now, so its tools may differ from the current ones. Recreating it gives it the current MCP.`
    : `Images ${andList(names)} hold Pharo MCP ${version}, and images are created with ${current} now, so their tools may differ from the current ones. Recreating them gives them the current MCP.`;
}

/**
 * Why an image does not record its calls through OpenTelemetry, said when
 * PLexus enrolls images, and what makes it record. `mcp` says where its MCP
 * came from: the pinned release, which recreating it renews, a script, or the
 * image it was copied from.
 */
export function recordsNothing(
  name: string,
  why: { reason?: string; detail?: string },
  mcp: "pin" | "script" | "image" | undefined,
): string {
  const remedies = {
    pin: "Recreating it gives it MCP's Telemetry group.",
    script: "Its script must load MCP's Telemetry group.",
    image: "Its MCP came with the image it was copied from: loading MCP's Telemetry group there and copying it again gives it one.",
  };
  const reasons: Record<string, string> = {
    "not-asked": "the PLexus that made it, or last started it, did not enroll images in OpenTelemetry.",
    "base-failed": `the base with MCP's Telemetry group failed to build${why.detail ? ` (${why.detail})` : ""}, so it was copied from the base without it. A create tries that base again a day after it failed.`,
    "load-failed": `loading MCP with its Telemetry group failed in it${why.detail ? ` (${why.detail.replace(/\.$/, "")})` : ""}, so it was copied again without that group. Copying it again tries again.`,
    "no-backend": `its MCP has no OpenTelemetry backend. ${remedies[mcp ?? "pin"]}`,
    "switch-failed": `its MCP server failed to switch to OpenTelemetry${why.detail ? `: ${why.detail.replace(/\.$/, "")}` : ""}.`,
  };
  return `Image ${name} does not record its calls: ${(why.reason === undefined ? undefined : reasons[why.reason]) ?? "its start did not say why."}`;
}

/** The telemetry of an image that records its calls, when the OTEL_* settings send them to no OTLP endpoint. */
export function recordedNotSent(): string {
  return "recorded, but the OTEL_* settings send it nowhere";
}

export function recordedNowhereToSend(): string {
  return "The images that record their calls through OpenTelemetry have OTEL_* settings that send them nowhere.";
}

/** A create, which the caller named the template of. */
export function created(
  name: string,
  from: {
    script?: string;
    everyStart?: boolean;
    template?: string;
    from?: string;
    keptMcp?: string;
    loadedMcp?: string;
    started?: boolean;
    disposable?: boolean;
  },
): string {
  const template =
    from.from !== undefined
      ? ` as a copy of ${from.from}${
          from.keptMcp !== undefined
            ? `, keeping its MCP${from.keptMcp === "unknown" ? ", which does not say its version" : ` (${from.keptMcp})`}`
            : from.loadedMcp !== undefined
              ? `, with MCP ${from.loadedMcp} loaded`
              : ""
        }`
      : from.template === undefined
        ? ""
        : ` from ${from.template}`;
  const script =
    from.script === undefined
      ? ""
      : `, with ${from.script} filed in instead of the pinned MCP${from.everyStart ? ", and again at every start" : ""}`;
  return `Created ${from.disposable ? "disposable " : ""}image ${name}${template}${script}${from.started ? "." : "; image_start starts it."}`;
}

/**
 * The repositories a copy kept whose clone is outside it, as a sentence that
 * follows the create's, or nothing when there are none.
 */
export function keptRepositories(kept: { elsewhere: number; missing: number }): string {
  const elsewhere = "elsewhere on this machine, which other images may write too";
  if (kept.elsewhere > 0 && kept.missing > 0) {
    return ` It keeps ${plural(kept.elsewhere + kept.missing, "Iceberg repository", "Iceberg repositories")} whose clone is outside it: ${kept.elsewhere} ${elsewhere}, and ${kept.missing} with none on this machine.`;
  }
  if (kept.elsewhere > 0) {
    return ` It keeps ${plural(kept.elsewhere, "Iceberg repository", "Iceberg repositories")} whose clone is ${elsewhere}.`;
  }
  return kept.missing > 0
    ? ` It keeps ${plural(kept.missing, "Iceberg repository", "Iceberg repositories")} with no clone on this machine.`
    : "";
}

/** A copy kept an MCP other than the one images are created with now, or one that does not say its version. */
export function keptOlderMcp(names: readonly string[], version: string, current: string): string {
  const held = version === "unknown" ? "a Pharo MCP that does not say its version" : `Pharo MCP ${version}`;
  return names.length === 1
    ? `Image ${names[0]} holds ${held}, kept from the image it was copied from, and images are created with ${current} now, so its tools may differ from the current ones. Updating MCP in the image it was copied from, and copying that again, brings them.`
    : `Images ${andList(names)} hold ${held}, kept from the images they were copied from, and images are created with ${current} now, so their tools may differ from the current ones. Updating MCP in the images they were copied from, and copying those again, brings them.`;
}

/** A copy given a template as well, which the image copied decides. */
export function fromTakesNoTemplate(): string {
  return "from copies an image, which decides its Pharo: it takes no template, category or fresh.";
}

/** A path given to copy that holds no image. */
export function noImageAt(given: string): string {
  return `There is no image at ${given}: from takes an image's .image file, the directory holding it, or the name of an image of this project.`;
}

/** A directory given to copy that holds several images, none named after it. */
export function severalImagesIn(dir: string, images: readonly string[]): string {
  return `${dir} holds several images, ${andList(images)}, and none is named after it: give the .image file to copy.`;
}

/** An image a copy refuses before copying anything, for `reason`. */
export function cannotCopy(imagePath: string, reason: string): string {
  return `${imagePath} cannot be copied: ${reason.replace(/\.$/, "")}.`;
}

/** The image copied was saved while it was copied, so the copy may hold half of each save. */
export function savedWhileCopied(imagePath: string): string {
  return `${imagePath} was saved while it was copied, so nothing was kept: create again once it is not saving.`;
}

/** A copy made while a VM ran the image copied: it holds that image's last save. */
export function copiedWhileRunning(source: string): string {
  return `A VM runs ${source}: the copy holds what it last saved, not what it holds now.`;
}

/** A create that copied an earlier build of its template, since building the current one failed for `reason`. */
export function olderBuild(name: string, template: string | undefined, reason: string): string {
  return `Image ${name} holds an earlier build of ${template ?? "its template"} than its archive has now: building from the current one failed (${reason.replace(/\.$/, "")}). A create tries again once the archive changes, or with fresh: true.`;
}

/** A create whose image did not take the project's checkout at `root`, for `reason`, or for what follows the answer. */
export function projectNotAttached(root: string, reason = "see the end of this answer."): string {
  return `It did not attach this project's checkout, ${root}: ${reason}`;
}

/** What the image answered when asked to attach the project's checkout under each of `names`, in turn. */
export function attachAnswer(...names: string[]): string {
  return `repository_attach as ${names.join(", then as ")}`;
}

/** The project's checkout attached under its directory's name, as the image refused its repository's `name` for `reason`. */
export function attachedUnderDirectoryName(name: string, reason: string): string {
  return `The checkout is attached under its directory's name, as the image did not take ${name}: ${reason}`;
}

/** The project's checkout attached, though it is sparse: `missing` of its `packages` are not on disk. */
export function sparseCheckout({ missing, packages }: { missing: readonly string[]; packages: number }): string {
  return `The checkout is sparse: ${missing.length} of its ${plural(packages, "package")} ${missing.length === 1 ? "is" : "are"} not on disk, which nobody deleted: ${firstOf(missing)}.`;
}

/** The project's checkout attached to an image made with another commit of the project, where `packages` differ. */
export function otherCommit(gap: { commit: string; checkoutOnly: number; imageOnly: number; packages: readonly string[] }): string {
  const { checkoutOnly, imageOnly, packages } = gap;
  const age = imageOnly === 0 ? "older than the checkout" : checkoutOnly === 0 ? "newer than the checkout" : "of another branch than the checkout";
  const counts = [
    ...(checkoutOnly === 0 ? [] : [`it lacks ${plural(checkoutOnly, "commit")} of the checkout`]),
    ...(imageOnly === 0 ? [] : [`${checkoutOnly === 0 ? "it" : ""} has ${plural(imageOnly, "commit")} the checkout has not`.trim()]),
  ];
  return `The project's code in the image is ${age}: made with commit ${gap.commit.slice(0, 8)}, ${counts.join(" and ")}. So ${plural(packages.length, "package")} ${packages.length === 1 ? "differs" : "differ"} without a change made in the image: ${firstOf(packages)}.`;
}

/** The first names of a list that may be long, and how many more there are. */
function firstOf(names: readonly string[], shown = 3): string {
  return names.length <= shown + 1 ? andList(names) : `${names.slice(0, shown).join(", ")} and ${names.length - shown} more`;
}

/** A call to an image tool while the server knows no project, which the host did not name. */
export function noProject(): string {
  return "This server does not know the project you work in: the host did not say. Call again with project, the absolute path of the directory you work in; later calls do not need it.";
}

/** A call to an image's tool while the server knows no project, so no image of its own. */
export function noProjectYet(): string {
  return "This server does not know the project you work in yet: call image_list with project, the absolute path of the directory you work in.";
}

/** A `project` argument that names no directory. */
export function projectNeeded(): string {
  return "project is the absolute path of the directory you work in.";
}

/** A `project` argument that is not an absolute path. */
export function projectNotAbsolute(given: string): string {
  return `project ${given} is not an absolute path: pass the absolute path of the directory you work in.`;
}

/** A `project` argument that names no directory there is. */
export function projectNotDirectory(given: string): string {
  return `project ${given} is not a directory.`;
}

/** A `project` argument naming another directory than the project the server learned. */
export function servesAnotherProject(project: string): string {
  return `This server serves the project in ${project}: a session has one project.`;
}

/** A start that asked for the window of an image already running without it. */
export function runsHeadless(): string {
  return "It runs without its window, which only a restart opens: image_stop with save: true, then image_start with display: interactive.";
}

/** A create that made its image, whose start then failed for `reason`. */
export function createdNotStarted(name: string, reason: string): string {
  return `Created image ${name}, but it did not start (image_start tries again): ${reason}`;
}

/** Refused as the server closes: nothing would stop what it launched. */
export function serverClosing(name: string): string {
  return `Image ${name} was not started: plexus mcp is closing.`;
}

export function started(name: string, how: { interactive?: boolean; everyStart?: string }): string {
  const clauses = [
    ...(how.interactive ? ["its window open"] : []),
    ...(how.everyStart === undefined ? [] : [`${how.everyStart} filed in again`]),
  ];
  return `Started image ${name}${clauses.length === 0 ? "" : `, with ${clauses.join(" and ")}`}.`;
}

/** What `plexus mcp` adds to a start while another image runs: a call naming no image goes to the only one that answers. */
export function passImage(name: string): string {
  return `Pass image: "${name}" to its tools while another image runs.`;
}

/** What `plexus mcp` adds to a start for a host that is not told when its tools change. */
export function toolsNotListed(name: string): string {
  return `This session does not list its tools: image_call with image: "${name}" lists them and calls them.`;
}

/** The same, for an image whose tools are not all those the session lists. */
export function someToolsNotListed(name: string): string {
  return `Its tools are not all as this session lists them: image_call with image: "${name}" lists them and calls them.`;
}

/** What a listed tool says first when the running images do not all define it alike. */
export function definedDifferently(): string {
  return "The running images define this tool differently, and one of them describes it below: image_call, given image and tool only, says what another image's does and takes.";
}

// `image_call`, when it calls no tool.

export function imageToolsListed(name: string, count: number): string {
  return count === 0
    ? `Image ${name} lists no tool.`
    : `Image ${name} lists ${plural(count, "tool")}. image_call with one as tool says what it takes, and calls it when given its arguments too.`;
}

export function imageToolTaken(name: string, tool: string): string {
  return `Not called yet: image_call with arguments, {} for none, calls ${tool} of image ${name}.`;
}

export function toolNotListed(name: string, tool: string, meant?: string): string {
  return meant === undefined
    ? `Image ${name} lists no tool ${tool}: image_call without tool lists those it has.`
    : `Image ${name} lists no tool ${tool}, but it lists ${meant}: call that instead.`;
}

/** A tool of the server's own, given to `image_call`. */
export function callDirectly(tool: string): string {
  return `${tool} is a tool of this server, not of an image: call it directly.`;
}

export function stopped(name: string): string {
  return `Stopped image ${name}; what it had not saved is lost.`;
}

/** A stop of a disposable image, which deleted it; `ran` when it was running. */
export function stoppedDisposable(name: string, ran: boolean): string {
  return ran ? `Stopped and deleted disposable image ${name}.` : `Deleted disposable image ${name}, which was not running.`;
}

/** A save asked of a disposable image, refused before anything is done. */
export function disposableNotSaved(name: string): string {
  return `Image ${name} is disposable, so a stop deletes it and a save would keep nothing; it was left as it was. To keep what it holds, save it with its save tool, then copy it: image_create with from: "${name}". image_stop without save stops and deletes it.`;
}

export function savedAndStopped(name: string): string {
  return `Saved and stopped image ${name}.`;
}

// A stop asked to save, when the image did not save and quit. Each says
// whether it still runs, and what to do next.

const killsInstead = `image_stop without save kills it, and ${startsAsSaved}`;

export function saveTakesNoCalls(name: string, pids: readonly number[], problem: string): string {
  return `Image ${name} runs as ${pidsText(pids)} but takes no calls: ${problem}, so it cannot save itself. image_stop without save kills ${vmsText(pids)}; ${startsAsSaved}`;
}

/**
 * The image did not take the save, and still runs: it could not be asked,
 * refused or failed the call, or answered it with an error. `reason` says
 * which.
 */
export function notSaved(name: string, reason: string): string {
  return `Image ${name} did not save: ${reason}. It still runs: ${killsInstead}`;
}

/**
 * The image still runs after the wait. One that has written to its image
 * file may still be writing it, which a kill would break.
 */
export function saveTimedOut(name: string, seconds: number, written: boolean): string {
  return written
    ? `Image ${name} began writing its image file but did not stop within ${seconds} s, and still runs: it may still be writing it, and a kill before it is done can leave the file broken. image_list shows when it has stopped.`
    : `Image ${name} did not save or stop within ${seconds} s, and still runs: ${killsInstead}`;
}

/** The image's VM has gone, and its image file was not written. */
export function stoppedUnsaved(name: string): string {
  return `Image ${name} stopped without writing its image file, so what it had not saved is lost. image_start starts it as it was last saved.`;
}

export function wasNotRunning(name: string): string {
  return `Image ${name} was not running.`;
}

export function deleted(name: string): string {
  return `Deleted image ${name} and its files.`;
}

export function deletedInScope(name: string, scope: string): string {
  return `Deleted image ${name} of scope ${scope} and its files.`;
}

/** Names of one call that name no image of another scope. */
export function noSuchImagesInScope(names: readonly string[], scope: string): string {
  return `${names.length === 1 ? `There is no image ${names[0]}` : `There are no images ${andList(names)}`} in scope ${scope}. image_list with all: true names every scope's images.`;
}

/** A bare project name that names several projects' scopes. */
export function severalScopesNamed(given: string, scopes: readonly string[]): string {
  return `Several projects' scopes are named ${given}: ${andList(scopes)}. Give image_delete the one image_list with all: true says, or the project's path.`;
}

export function stoppedAndDeleted(name: string): string {
  return `Stopped image ${name} without saving, and deleted it and its files.`;
}

// Arguments checked against a tool's schema, in MCP's words.

export function invalidArguments(tool: string, violations: readonly string[]): string {
  return [`Invalid arguments for ${tool}.`, ...violations].join(" ");
}

export function argumentRequired(argument: string): string {
  return `${argument} is required.`;
}

export function argumentBlank(argument: string): string {
  return `${argument} is blank; leave it out or give it a value.`;
}

export function argumentNotOneOf(argument: string, accepted: readonly string[], actual: string): string {
  return `${argument} must be ${orList(accepted)}, not ${actual}.`;
}

export function argumentType(argument: string, types: readonly string[], actual: string): string {
  return `${argument} must be ${orList(types)}, not ${actual}.`;
}

export function argumentItem(argument: string, type: string, actual: string): string {
  return `${argument} must list non-blank ${type}s, not ${actual}.`;
}

export function argumentNotAccepted(argument: string, accepted: readonly string[]): string {
  return accepted.length === 0
    ? `${argument} is not accepted here.`
    : `${argument} is not accepted here; expected one of ${accepted.join(", ")}.`;
}

/** "a", "a or b", "a, b or c", as MCP lists the values a schema allows. */
function orList(items: readonly string[]): string {
  if (items.length <= 2) {
    return items.join(" or ");
  }
  return `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}
