/**
 * The two Smalltalk scripts PLexus runs in an image. Both must run on Pharo
 * 10 to 15.
 */

/** Where the pinned MCP comes from: the release's tag of Evref-BL/MCP. */
export function pharoMcpRepository(version: string) {
  return {
    githubUser: "Evref-BL",
    project: "MCP",
    commitish: `v${version}`,
    path: "src",
    baseline: "MCP",
  } as const;
}

export type PrepareSource =
  | { kind: "pin"; version: string; telemetry?: boolean }
  | { kind: "script"; script: string }
  | {
      kind: "copy";
      /** The directory copied, as given and as its real path: its clones are the copy's now. */
      sources: readonly string[];
      /** Loaded when the image has no MCP, unless a script is filed in instead. */
      pin: { version: string; telemetry?: boolean };
      script?: string;
      /** A repository attached once started: one of that name the image has is forgotten, and its clone deleted. */
      attaches?: string;
    };

function smalltalkString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function smalltalkPath(value: string): string {
  return smalltalkString(value.replace(/\\/g, "/"));
}

// A properties value is one line.
const errorText =
  "((error description copyReplaceAll: String cr with: ' ') copyReplaceAll: String lf with: ' ')";

/** The longest error a start script writes as why the server records nothing. */
const detailLength = 300;

/**
 * Every image PLexus starts runs the user's stored Pharo settings and startup
 * scripts, as it passes no `--no-default-preferences`: their proxy and
 * credentials are wanted there, but "share repositories between images" would
 * have the image clone into, and check out in, the clones the user's own
 * images use. Both scripts turn it off after the settings ran and before
 * anything clones, so an image keeps its clones in its own directory.
 */
const ownClones = [
  `  (Smalltalk globals at: #IceLibgitRepository ifAbsent: [ nil ]) ifNotNil: [ :class |`,
  `    (class respondsTo: #shareRepositoriesBetweenImages:) ifTrue: [ class shareRepositoriesBetweenImages: false ] ].`,
].join("\n");

/** Writes the failed status; `phase`, a variable, names the step that failed when it is not nil. */
function failureWriter(file: string, indent: string, phase?: string): string {
  return [
    `${indent}${file} ensureDelete.`,
    `${indent}${file} writeStreamDo: [ :stream |`,
    `${indent}  stream nextPutAll: 'status=failed'; cr;`,
    `${indent}    nextPutAll: 'message='; nextPutAll: ${errorText}; cr${phase === undefined ? " ]." : "."}`,
    ...(phase === undefined
      ? []
      : [`${indent}  ${phase} ifNotNil: [ :each | stream nextPutAll: 'phase='; nextPutAll: each; cr ] ].`]),
  ].join("\n");
}

/**
 * Get MCP into a fresh image, save it and quit. The pinned release is loaded
 * with the Metacello expression PLexus has always used, with its `Telemetry`
 * group beside its default one when telemetry is asked for; a script is filed
 * in instead. The status says whether MCP then has its OpenTelemetry backend
 * (`telemetry=on`), which a script may or may not have loaded.
 *
 * The image clones `github://` repositories over HTTPS, as a public one needs
 * no credentials that way, before it loads anything and in the image saved.
 *
 * A pinned load forgets the Iceberg repositories it registered whose clone is
 * in the build directory, which a base is renamed away from, and the status
 * names those clones (`clone=`) for PLexus to delete once the image has quit:
 * a clone left without its repository is taken by a later load of the same
 * project for one it must not overwrite, which then fails. A clone elsewhere
 * stays registered. A script's are kept, since its image is built where it
 * stays.
 */
export function prepareScript(source: PrepareSource): string {
  if (source.kind === "copy") {
    return copyScript(source);
  }
  const load = source.kind === "pin" ? pinLoad(source) : `  ${smalltalkPath(source.script)} asFileReference fileIn.`;
  const forget = source.kind === "pin" ? forgetNewClones : "";

  return `"Written by PLexus to prepare this image. Do not edit."
| dir status repositoriesBefore clones |
dir := FileLocator imageDirectory asFileReference / 'plexus'.
dir ensureCreateDirectory.
status := dir / 'prepare-status.properties'.
clones := OrderedCollection new.
[
${httpsClones}
${ownClones}
  repositoriesBefore := (Smalltalk globals at: #IceRepository ifAbsent: [ nil ])
    ifNil: [ #() ] ifNotNil: [ :class | class registry copy ].
${load}
  (Smalltalk globals includesKey: #MCP)
    ifFalse: [ Error signal: 'MCP is not in the image after loading.' ].
${forget}
  status ensureDelete.
  status writeStreamDo: [ :stream |
${statusLines}
    clones do: [ :each | stream nextPutAll: 'clone='; nextPutAll: each; cr ] ].
  Smalltalk snapshot: true andQuit: true ]
    on: Error
    do: [ :error |
${failureWriter("status", "      ")}
      Smalltalk exitFailure ]
`;
}

/**
 * Make a copy of another image the copy's own, save it and quit.
 *
 * - **Servers.** The web servers the image was saved running, its own MCP
 *   server among them, restarted when the copy started, on the ports the
 *   image they were copied from may hold: they are stopped, so the copy is
 *   saved with none, and PLexus starts the MCP server it serves.
 * - **Local directory.** The image's local directory, and the package cache
 *   in it, may be the absolute path of the directory copied: both are reset to
 *   the copy's own.
 * - **Clones.** Repositories whose clone is in the directory copied are
 *   pointed at the copy's clone, when the copy holds one with its own `.git`
 *   directory. The others, the clones of the user's own images or ones left
 *   out of the copy, are forgotten, so the copy writes only its own. A
 *   repository named `attaches`, which is attached to the copy once started,
 *   is forgotten too, and its clone in the copy named for PLexus to delete.
 * - **MCP.** An MCP the image has is kept, and the status says its version
 *   (`mcp.version`) where it says one; one older than 2.0.0, which never
 *   says the port it serves on, is refused. An image without MCP gets the
 *   pinned release, whose new clones are forgotten and named as a base's are
 *   (`mcp.loaded=true`); its Telemetry group is loaded apart, so that a
 *   failure there says so (`phase=telemetry`). A script is filed in instead of
 *   that load.
 */
function copyScript(source: Extract<PrepareSource, { kind: "copy" }>): string {
  const load =
    source.script === undefined
      ? [
          `  (Smalltalk globals includesKey: #MCP) ifFalse: [`,
          pinLoad({ kind: "pin", version: source.pin.version }),
          `    loaded := true.`,
          ...(source.pin.telemetry
            ? [`    phase := 'telemetry'.`, telemetryLoad(source.pin.version), `    phase := nil.`]
            : []),
          `    ].`,
        ].join("\n")
      : `  ${smalltalkPath(source.script)} asFileReference fileIn.`;
  const attaches =
    source.attaches === undefined
      ? ""
      : [
          `  (Smalltalk globals at: #IceRepository ifAbsent: [ nil ]) ifNotNil: [ :class |`,
          `    (class registry select: [ :each | each name = ${smalltalkString(source.attaches)} ]) do: [ :each |`,
          `      class registry remove: each ifAbsent: [ ].`,
          `      ([ each location ] on: Error do: [ :error | nil ]) ifNotNil: [ :place |`,
          `        (here contains: place asFileReference) ifTrue: [ clones add: place asFileReference fullName ] ] ] ].`,
        ].join("\n");
  return `"Written by PLexus to prepare this copy of another image. Do not edit."
| dir status repositoriesBefore clones here sources loaded phase |
dir := FileLocator imageDirectory asFileReference / 'plexus'.
dir ensureCreateDirectory.
status := dir / 'prepare-status.properties'.
clones := OrderedCollection new.
loaded := false.
[
  (Smalltalk globals at: #ZnServer ifAbsent: [ nil ]) ifNotNil: [ :class |
    (class respondsTo: #managedServers) ifTrue: [
      class managedServers copy do: [ :each | [ each stop ] on: Error do: [ :error | nil ] ] ] ].
  (Smalltalk globals at: #SystemResolver ifAbsent: [ nil ]) ifNotNil: [ :class |
    (class hasClassVarNamed: #UserLocalDirectory) ifTrue: [ class classVarNamed: #UserLocalDirectory put: nil ] ].
  (Smalltalk globals at: #MCCacheRepository ifAbsent: [ nil ]) ifNotNil: [ :class |
    (class respondsTo: #reset) ifTrue: [ class reset ] ].
${httpsClones}
${ownClones}
  here := FileLocator imageDirectory asFileReference.
  sources := { ${source.sources.map((each) => `${smalltalkPath(each)} asFileReference`).join(". ")} }.
  (Smalltalk globals at: #IceRepository ifAbsent: [ nil ]) ifNotNil: [ :class |
    class registry copy do: [ :each |
      | location copied target |
      location := [ each location ifNotNil: [ :place | place asFileReference ] ]
        on: Error do: [ :error | nil ].
      location ifNotNil: [
        copied := sources detect: [ :one | one = location or: [ one contains: location ] ] ifNone: [ nil ].
        target := copied ifNotNil: [ here resolve: (location relativeTo: copied) ].
        (target notNil and: [ (target / '.git') isDirectory ])
          ifTrue: [ each location: target ]
          ifFalse: [ (here contains: location) ifFalse: [ class registry remove: each ifAbsent: [ ] ] ] ] ] ].
${attaches}
  repositoriesBefore := (Smalltalk globals at: #IceRepository ifAbsent: [ nil ])
    ifNil: [ #() ] ifNotNil: [ :class | class registry copy ].
  (Smalltalk globals includesKey: #MCP) ifTrue: [
    ((Smalltalk globals at: #MCPSocketSafeZnServer ifAbsent: [ nil ])
      ifNil: [ false ]
      ifNotNil: [ :class | class includesSelector: #initializeServerSocket ])
        ifFalse: [ Error signal: 'its MCP is older than 2.0.0, whose server never says the port it serves on: updating MCP in the image copied, and copying it again, gives it one PLexus starts' ] ].
${load}
  (Smalltalk globals includesKey: #MCP)
    ifFalse: [ Error signal: 'MCP is not in the image after loading.' ].
  loaded ifTrue: [
${forgetNewClones}
    ].
  status ensureDelete.
  status writeStreamDo: [ :stream |
${statusLines}
    stream nextPutAll: 'mcp.loaded='; nextPutAll: loaded printString; cr.
    ((Smalltalk globals at: #MCP) class includesSelector: #version) ifTrue: [
      stream nextPutAll: 'mcp.version='; nextPutAll: (Smalltalk globals at: #MCP) version asString; cr ].
    clones do: [ :each | stream nextPutAll: 'clone='; nextPutAll: each; cr ] ].
  Smalltalk snapshot: true andQuit: true ]
    on: Error
    do: [ :error |
${failureWriter("status", "      ", "phase")}
      Smalltalk exitFailure ]
`;
}

const httpsClones = [
  `  (Smalltalk globals at: #Iceberg ifAbsent: [ nil ]) ifNotNil: [ :class |`,
  `    (class respondsTo: #remoteTypeSelector:) ifTrue: [ class remoteTypeSelector: #httpsUrl ] ].`,
].join("\n");

const forgetNewClones = [
  `  (Smalltalk globals at: #IceRepository ifAbsent: [ nil ]) ifNotNil: [ :class |`,
  `    (class registry reject: [ :each | repositoriesBefore includes: each ]) do: [ :each |`,
  `      | location |`,
  `      location := [ each location ifNotNil: [ :place | place asFileReference ] ]`,
  `        on: Error do: [ :error | nil ].`,
  `      (location isNil or: [ FileLocator imageDirectory asFileReference contains: location ]) ifTrue: [`,
  `        class registry remove: each ifAbsent: [ ].`,
  `        location ifNotNil: [ clones add: location fullName ] ] ] ].`,
].join("\n");

const statusLines = [
  `    stream nextPutAll: 'status=ok'; cr;`,
  `      nextPutAll: 'telemetry=';`,
  `      nextPutAll: (((Smalltalk globals at: #MCP) canUnderstand: #useOpenTelemetryObservability)`,
  `        ifTrue: [ 'on' ] ifFalse: [ 'off' ]); cr.`,
].join("\n");

function metacello(version: string): string[] {
  const repository = pharoMcpRepository(version);
  return [
    `  Metacello new`,
    `    githubUser: ${smalltalkString(repository.githubUser)} project: ${smalltalkString(repository.project)} commitish: ${smalltalkString(repository.commitish)} path: ${smalltalkString(repository.path)};`,
    `    baseline: ${smalltalkString(repository.baseline)};`,
  ];
}

const hasBackend = [
  `  (Smalltalk globals at: #MCP ifAbsent: [ nil ]) ifNotNil: [ :class |`,
  `    (class canUnderstand: #useOpenTelemetryObservability)`,
  `      ifFalse: [ Error signal: 'MCP has no OpenTelemetry backend after loading its Telemetry group.' ] ].`,
];

function pinLoad(source: Extract<PrepareSource, { kind: "pin" }>): string {
  return [
    ...metacello(source.version),
    source.telemetry ? `    load: #( 'default' 'Telemetry' ).` : `    load.`,
    ...(source.telemetry ? hasBackend : []),
  ].join("\n");
}

/** MCP's Telemetry group, loaded once its default one is. */
function telemetryLoad(version: string): string {
  return [...metacello(version), `    load: #( 'Telemetry' ).`, ...hasBackend].join("\n");
}

/**
 * Start this image's MCP server and say where it listens. The same text for
 * every image, but for whether telemetry is asked: everything else it needs
 * it finds from the image's own directory.
 *
 * Port 0 asks the system for a free port; the file names the port bound and
 * the pid that bound it, written under another name and renamed so that a
 * reader never sees half of it. The pid is `LibC>>#getpid`'s where the image
 * has it, else `LibC>>#currentProcessId`'s, which Pharo 10 has. It never
 * saves the image.
 *
 * With telemetry, a server that has an OpenTelemetry backend is switched to
 * it before it starts; one without is started as it is, and a backend that
 * fails to switch leaves it so too. The file says whether the server records
 * through OpenTelemetry (`telemetry=on`), and when not, why
 * (`telemetry.reason`, `telemetry.detail`): see `TelemetryOffReason`.
 */
export function startScript(options: { telemetry?: boolean } = {}): string {
  const observability = options.telemetry
    ? [
        `  telemetry := 'no-backend'.`,
        `  (mcp respondsTo: #useOpenTelemetryObservability) ifTrue: [`,
        `    telemetry := [ mcp useOpenTelemetryObservability. nil ]`,
        `      on: Error`,
        `      do: [ :error | failure := ${errorText}. 'switch-failed' ] ].`,
        ``,
      ].join("\n")
    : `  telemetry := 'not-asked'.\n`;
  return `"Written by PLexus to start this image's MCP server. Do not edit."
| dir status mcp port pid endpoint temporary telemetry failure records |
dir := FileLocator imageDirectory asFileReference / 'plexus'.
status := dir / 'start-status.properties'.
[
${ownClones}
  (dir / 'on-start') exists ifTrue: [
    (dir / 'on-start') contents lines
      detect: [ :line | line trimBoth notEmpty ]
      ifFound: [ :line | line trimBoth asFileReference fileIn ] ].
  (Smalltalk globals includesKey: #MCP)
    ifFalse: [ Error signal: 'MCP is not in the image.' ].
  (Smalltalk globals at: #PLexusMCPServer ifAbsent: [ nil ])
    ifNotNil: [ :previous | [ previous stop ] on: Error do: [ :error | nil ] ].
  pid := [
    | libc |
    libc := (Smalltalk globals at: #LibC) uniqueInstance.
    (libc respondsTo: #getpid)
      ifTrue: [ libc getpid ]
      ifFalse: [ libc currentProcessId ] ]
    on: Error do: [ :error | nil ].
  mcp := (Smalltalk globals at: #MCP) new.
${observability}  mcp port: 0.
  mcp start.
  port := mcp port.
  (port isInteger and: [ port > 0 ])
    ifFalse: [ Error signal: 'MCP did not report a bound port after starting.' ].
  Smalltalk globals at: #PLexusMCPServer put: mcp.
  records := [
    (mcp respondsTo: #observability) and: [
      (Smalltalk globals at: #MCPOpenTelemetryObservabilityBackend ifAbsent: [ nil ])
        ifNil: [ false ]
        ifNotNil: [ :backend | mcp observability isKindOf: backend ] ] ]
    on: Error do: [ :error | false ].
  endpoint := dir / 'endpoint.properties'.
  temporary := dir / 'endpoint.properties.tmp'.
  temporary ensureDelete.
  temporary writeStreamDo: [ :stream |
    stream nextPutAll: 'transport=http'; cr.
    stream nextPutAll: 'host=127.0.0.1'; cr.
    stream nextPutAll: 'port='; nextPutAll: port asString; cr.
    stream nextPutAll: 'path=/'; cr.
    pid ifNotNil: [ :value | stream nextPutAll: 'pid='; nextPutAll: value asString; cr ].
    records
      ifTrue: [ stream nextPutAll: 'telemetry=on'; cr ]
      ifFalse: [
        stream nextPutAll: 'telemetry=off'; cr.
        telemetry ifNotNil: [ :reason | stream nextPutAll: 'telemetry.reason='; nextPutAll: reason; cr ].
        failure ifNotNil: [ :text |
          stream nextPutAll: 'telemetry.detail='; nextPutAll: (text first: (text size min: ${detailLength})); cr ] ] ].
  endpoint ensureDelete.
  temporary renameTo: endpoint basename ]
    on: Error
    do: [ :error |
${failureWriter("status", "      ")}
      Smalltalk exitFailure ].
Semaphore new wait.
`;
}
