/**
 * The two Smalltalk scripts PLexus runs in an image. Both must run on Pharo
 * 9 to 15.
 */

/** Where the pinned MCP comes from: the release's tag of Evref-BL/MCP. */
function pharoMcpRepository(version: string) {
  return {
    githubUser: "Evref-BL",
    project: "MCP",
    commitish: `v${version}`,
    path: "src",
    baseline: "MCP",
  } as const;
}

/** The pinned MCP to load, and the directory its clones go in when that is not the image's own. */
interface PinSource {
  version: string;
  telemetry?: boolean;
  clonesAt?: string;
}

export type PrepareSource =
  | ({ kind: "pin" } & PinSource)
  | { kind: "script"; script: string; localLink?: string }
  | {
      kind: "copy";
      /** The directory copied, as given and as its real path: its clones are the copy's now. */
      sources: readonly string[];
      /** The links its local directory was reached through, when it had one: the clones a full path names there are the copy's too. */
      sourceLinks?: readonly string[];
      /** Loaded when the image has no MCP, unless a script is filed in instead. */
      pin: PinSource;
      script?: string;
      /** The copy's own link, for what the script clones. */
      localLink?: string;
      /**
       * A checkout attached once started, by the repository name it takes,
       * its place and the packages it holds: a repository the image has of
       * that name, or at that place, is forgotten, as the attach takes its
       * place, and one holding one of those packages under another name is
       * kept with no location; the clone of either is deleted if the copy
       * holds it.
       */
      attaches?: { name: string; location: string; packages: readonly string[] };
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
 * scripts, as it passes no `--no-default-preferences`, and a started image
 * keeps them all, "share repositories between images" included. A load of
 * MCP turns that one off after the settings ran and before anything clones:
 * a base is copied for every image of its template, and the MCP it clones
 * must not be registered in the clones the user's own images share. A copy
 * puts the image's own setting back once loaded, unless a script turned it
 * on.
 */
const ownClones = [
  `  (Smalltalk globals at: #IceLibgitRepository ifAbsent: [ nil ]) ifNotNil: [ :class |`,
  `    (class respondsTo: #shareRepositoriesBetweenImages:) ifTrue: [ class shareRepositoriesBetweenImages: false ] ].`,
].join("\n");

/**
 * Has the image reach its local directory through this link, whose path is
 * short, for this run: Iceberg clones there. It is a resolver before Pharo's
 * own among those that find its directories, which Pharo makes anew each time
 * an image opens: no setting changes, and an image opened without PLexus has
 * nothing of it. It decides each time it is asked, so a local directory the
 * user sets, before or during the run, is the one used. Its class has no
 * name, so nothing lists it.
 */
function useLocalLink(link: string): string {
  const localDirectory = [
    `localDirectory`,
    `^ self class userLocalDirectory = self class defaultLocalDirectory`,
    `ifTrue: [ ${smalltalkPath(link)} asFileReference ]`,
    `ifFalse: [ super localDirectory ]`,
  ].join(" ");
  return [
    `  [ ${smalltalkPath(link)} asFileReference isDirectory ifTrue: [`,
    `    | resolvers class linked |`,
    `    resolvers := (Smalltalk globals at: #FileLocator) classVarNamed: #Resolver.`,
    `    class := (Smalltalk globals at: #SystemResolver) newAnonymousSubclass.`,
    `    class addSelectorSilently: #localDirectory withMethod: (class compiler compile: ${smalltalkString(localDirectory)}).`,
    `    linked := class new.`,
    `    linked addResolver: resolvers next.`,
    `    resolvers instVarNamed: 'next' put: linked ] ]`,
    `    on: Error do: [ :error | nil ].`,
  ].join("\n");
}

/** Ends what `useLocalLink` did. */
const localLinkUnused = [
  `  [ | resolvers |`,
  `    resolvers := (Smalltalk globals at: #FileLocator) classVarNamed: #Resolver.`,
  `    resolvers next class isAnonymous ifTrue: [ resolvers instVarNamed: 'next' put: resolvers next next ] ]`,
  `    on: Error do: [ :error | nil ].`,
].join("\n");

/** Says that the image reached the preparation script. */
const reachedWriter = [
  `  status ensureDelete.`,
  `  status writeStreamDo: [ :stream | stream nextPutAll: 'status=reached'; cr ].`,
].join("\n");

function failureWriter(file: string, indent: string): string {
  return [
    `${indent}${file} ensureDelete.`,
    `${indent}${file} writeStreamDo: [ :stream |`,
    `${indent}  stream nextPutAll: 'status=failed'; cr;`,
    `${indent}    nextPutAll: 'message='; nextPutAll: ${errorText}; cr ].`,
  ].join("\n");
}

/**
 * Get MCP into a fresh image, save it and quit. The pinned release is loaded
 * with the Metacello expression PLexus has always used, with its `Telemetry`
 * group beside its default one when telemetry is asked for; a script is filed
 * in instead. The status says whether MCP then has its OpenTelemetry backend
 * (`telemetry=on`), which a script may or may not have loaded. It says first
 * that the script was reached, as a start's does.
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
  const load = source.kind === "pin" ? pinLoad(source) : scriptLoad(source);
  const forget = source.kind === "pin" ? forgetNewClones(source.clonesAt) : "";

  return `"Written by PLexus to prepare this image. Do not edit."
| dir status repositoriesBefore clones sharedLocation |
dir := FileLocator imageDirectory asFileReference / 'plexus'.
dir ensureCreateDirectory.
status := dir / 'prepare-status.properties'.
clones := OrderedCollection new.
[
${reachedWriter}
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
 * Make a copy of another image the copy's own, save it and quit. Its status
 * file says first that the script was reached, as a start's does:
 *
 * - the servers the image was saved running are stopped, so that the copy,
 *   saved with none, never serves on the ports of the image copied;
 * - a local directory or package cache in the directory copied is the
 *   copy's, and one elsewhere is kept;
 * - every repository stays registered. One whose clone was copied, with its
 *   `.git` directory, is pointed at the copy's, and the others in the
 *   directory copied, such as a worktree's, are kept with no location, as
 *   Iceberg shows a local repository missing, so that the copy never writes
 *   the image copied; those outside it are kept as the image had them, a
 *   clone the user's images share or one with no clone on this machine, and
 *   the status counts them (`repositories.elsewhere`, `repositories.missing`);
 * - of the checkout `attaches` names, attached once started, a repository
 *   of its name or at its place is forgotten, as the attach takes its place,
 *   and one holding one of its packages is kept with no location; their clone is named for
 *   PLexus to delete when the copy holds it;
 * - the repositories not in the copy are set aside while the pinned MCP
 *   loads, and put back after, in their order;
 * - "share repositories between images" is off while MCP loads, and
 *   Iceberg clones over HTTPS; both are put back as the image had them,
 *   unless a script set them;
 * - an MCP the image has is kept, its version said (`mcp.version`) where it
 *   says one, but refused before 2.0.0, which never says the port it serves
 *   on; an image without MCP gets the pinned release, its new clones
 *   forgotten as a base's are (`mcp.loaded=true`), or the script instead.
 */
function copyScript(source: Extract<PrepareSource, { kind: "copy" }>): string {
  const load =
    source.script === undefined
      ? [
          `  (Smalltalk globals includesKey: #MCP) ifFalse: [`,
          `    (Smalltalk globals at: #IceRepository ifAbsent: [ nil ]) ifNotNil: [ :class |`,
          `      order := class registry copy.`,
          `      aside := order reject: [ :each | (placeOf value: each) ifNil: [ false ] ifNotNil: [ :location | inside value: location ] ].`,
          `      aside do: [ :each | class registry remove: each ifAbsent: [ ] ] ].`,
          `    local ifNotNil: [ (Smalltalk globals at: #SystemResolver) classVarNamed: #UserLocalDirectory put: nil ].`,
          pinLoad(source.pin),
          `    loaded := true ].`,
        ].join("\n")
      : scriptLoad({ script: source.script, ...(source.localLink === undefined ? {} : { localLink: source.localLink }) });
  const attaches =
    source.attaches === undefined
      ? ""
      : [
          `  (Smalltalk globals at: #IceRepository ifAbsent: [ nil ]) ifNotNil: [ :class |`,
          `    | packages |`,
          `    packages := #( ${source.attaches.packages.map(smalltalkString).join(" ")} ).`,
          `    class registry copy do: [ :each |`,
          `      | named |`,
          `      named := each name = ${smalltalkString(source.attaches.name)}`,
          `        or: [ (placeOf value: each) = ${smalltalkPath(source.attaches.location)} asFileReference ].`,
          `      (named or: [`,
          `        ([ each workingCopy packageNames ] on: Error do: [ :error | #() ])`,
          `          anySatisfy: [ :package | packages includes: package asString ] ]) ifTrue: [`,
          `        (placeOf value: each) ifNotNil: [ :place |`,
          `          (here contains: place) ifTrue: [ clones add: place fullName ] ].`,
          `        named`,
          `          ifTrue: [ class registry remove: each ifAbsent: [ ] ]`,
          `          ifFalse: [ each location: nil ] ] ] ].`,
        ].join("\n");
  return `"Written by PLexus to prepare this copy of another image. Do not edit."
| dir status repositoriesBefore clones sharedLocation here sources links ownLinks local loaded shared remoteType order aside placeOf copiedAt inside elsewhere missing |
dir := FileLocator imageDirectory asFileReference / 'plexus'.
dir ensureCreateDirectory.
status := dir / 'prepare-status.properties'.
clones := OrderedCollection new.
loaded := false.
aside := #().
placeOf := [ :repository |
  [ repository location ifNotNil: [ :place | place asFileReference ] ] on: Error do: [ :error | nil ] ].
copiedAt := [ :location |
  (sources detect: [ :one | one = location or: [ one contains: location ] ] ifNone: [ nil ])
    ifNotNil: [ :copied | here resolve: (location relativeTo: copied) ]
    ifNil: [
      (links detect: [ :one | one contains: location ] ifNone: [ nil ])
        ifNotNil: [ :link | FileLocator localDirectory resolve: (location relativeTo: link) ] ] ].
inside := [ :location | location = here or: [ (here contains: location) or: [ ownLinks anySatisfy: [ :one | one contains: location ] ] ] ].
elsewhere := 0.
missing := 0.
[
${reachedWriter}
  (Smalltalk globals at: #ZnServer ifAbsent: [ nil ]) ifNotNil: [ :class |
    (class respondsTo: #managedServers) ifTrue: [
      class managedServers copy do: [ :each | [ each stop ] on: Error do: [ :error | nil ] ] ] ].
  here := FileLocator imageDirectory asFileReference.
  sources := { ${source.sources.map((each) => `${smalltalkPath(each)} asFileReference`).join(". ")} }.
  links := { ${(source.sourceLinks ?? []).map((each) => `${smalltalkPath(each)} asFileReference`).join(". ")} }.
  ownLinks := { ${source.localLink === undefined ? "" : `${smalltalkPath(source.localLink)} asFileReference`} }.
${ownDirectories}
  remoteType := (Smalltalk globals at: #Iceberg ifAbsent: [ nil ]) ifNotNil: [ :class |
    (class respondsTo: #remoteTypeSelector) ifTrue: [ class remoteTypeSelector ] ].
${httpsClones}
  shared := (Smalltalk globals at: #IceLibgitRepository ifAbsent: [ nil ]) ifNotNil: [ :class |
    (class respondsTo: #shareRepositoriesBetweenImages) ifTrue: [ class shareRepositoriesBetweenImages ] ].
${ownClones}
  (Smalltalk globals at: #IceRepository ifAbsent: [ nil ]) ifNotNil: [ :class |
    class registry copy do: [ :each |
      (placeOf value: each) ifNotNil: [ :location |
        (copiedAt value: location) ifNotNil: [ :target |
          (target / '.git') isDirectory
            ifTrue: [ each location: target ]
            ifFalse: [ each location: nil ] ] ] ] ].
${attaches}
  repositoriesBefore := (Smalltalk globals at: #IceRepository ifAbsent: [ nil ])
    ifNil: [ #() ] ifNotNil: [ :class | class registry copy ].
  (Smalltalk globals includesKey: #MCP) ifTrue: [
    ((Smalltalk globals at: #MCPSocketSafeZnServer ifAbsent: [ nil ])
      ifNil: [ false ]
      ifNotNil: [ :class | class includesSelector: #initializeServerSocket ])
        ifFalse: [
          status ensureDelete.
          status writeStreamDo: [ :stream |
            stream nextPutAll: 'status=refused'; cr;
              nextPutAll: 'message=its MCP is older than 2.0.0, whose server never says the port it serves on. Updating MCP in it lets it be copied'; cr ].
          Smalltalk exitFailure ] ].
${load}
  (Smalltalk globals includesKey: #MCP)
    ifFalse: [ Error signal: 'MCP is not in the image after loading.' ].
  loaded ifTrue: [
${forgetNewClones(source.pin.clonesAt)}
    ].
  (loaded and: [ local notNil ])
    ifTrue: [ (Smalltalk globals at: #SystemResolver) classVarNamed: #UserLocalDirectory put: local ].
${restoreAside}
  shared ifNotNil: [
    (Smalltalk globals at: #IceLibgitRepository) shareRepositoriesBetweenImages
      ifFalse: [ (Smalltalk globals at: #IceLibgitRepository) shareRepositoriesBetweenImages: shared ] ].
  remoteType ifNotNil: [
    (Smalltalk globals at: #Iceberg) remoteTypeSelector = #httpsUrl
      ifTrue: [ (Smalltalk globals at: #Iceberg) remoteTypeSelector: remoteType ] ].
${countOutside}
  status ensureDelete.
  status writeStreamDo: [ :stream |
${statusLines}
    stream nextPutAll: 'mcp.loaded='; nextPutAll: loaded printString; cr.
    stream nextPutAll: 'repositories.elsewhere='; nextPutAll: elsewhere printString; cr.
    stream nextPutAll: 'repositories.missing='; nextPutAll: missing printString; cr.
    ((Smalltalk globals at: #MCP) class includesSelector: #version) ifTrue: [
      stream nextPutAll: 'mcp.version='; nextPutAll: (Smalltalk globals at: #MCP) version asString; cr ].
    clones do: [ :each | stream nextPutAll: 'clone='; nextPutAll: each; cr ] ].
  Smalltalk snapshot: true andQuit: true ]
    on: Error
    do: [ :error |
${failureWriter("status", "      ")}
      Smalltalk exitFailure ]
`;
}

/**
 * The local directory and package cache the image names, where they are in
 * the directory copied, are the copy's: a local directory there is the
 * copy's own, its default when it is that, and the package cache is made
 * again, in the copy's local directory. One elsewhere, a setting of the
 * user's, is kept, as a copy made by hand keeps it (`local`), but for the
 * pinned load, which clones into the copy's own.
 */
const ownDirectories = [
  `  (Smalltalk globals at: #SystemResolver ifAbsent: [ nil ]) ifNotNil: [ :class |`,
  `    (class hasClassVarNamed: #UserLocalDirectory) ifTrue: [`,
  `      (class classVarNamed: #UserLocalDirectory) ifNotNil: [ :given |`,
  `        (copiedAt value: given asFileReference)`,
  `          ifNil: [ local := given ]`,
  `          ifNotNil: [ :target |`,
  `            class classVarNamed: #UserLocalDirectory`,
  `              put: (target = (here / 'pharo-local') ifTrue: [ nil ] ifFalse: [ target ]) ] ] ] ].`,
  `  (Smalltalk globals at: #MCCacheRepository ifAbsent: [ nil ]) ifNotNil: [ :class |`,
  `    ([ class cacheDirectory asFileReference ] on: Error do: [ :error | nil ]) ifNotNil: [ :cache |`,
  `      (copiedAt value: cache) ifNotNil: [ :target | class reset ] ] ].`,
].join("\n");

const httpsClones = [
  `  (Smalltalk globals at: #Iceberg ifAbsent: [ nil ]) ifNotNil: [ :class |`,
  `    (class respondsTo: #remoteTypeSelector:) ifTrue: [ class remoteTypeSelector: #httpsUrl ] ].`,
].join("\n");

/**
 * Puts back the repositories set aside while the pinned MCP loaded, in the
 * order the image had them, once its new clones are forgotten. Metacello
 * takes a registered repository of a project's name for that project: it
 * checks the version it loads out in its clone, which must not be one
 * outside the copy, and forgets one with no clone.
 */
const restoreAside = [
  `  (Smalltalk globals at: #IceRepository ifAbsent: [ nil ]) ifNotNil: [ :class |`,
  `    aside isEmpty ifFalse: [`,
  `      | now |`,
  `      now := class registry copy.`,
  `      class registry removeAll: now.`,
  `      (order select: [ :each | (aside includes: each) or: [ now includes: each ] ]) do: [ :each | class registry add: each ].`,
  `      (now reject: [ :each | order includes: each ]) do: [ :each | class registry add: each ] ] ].`,
].join("\n");

/**
 * Counts the repositories the copy keeps whose location is outside it: those
 * whose clone is there on this machine, which other images may write too,
 * and those with none there, such as a CI's, which Iceberg can repair and the
 * user's scripts bind. One that names no location, as Pharo registers its
 * own projects, never had a clone, and is not counted.
 */
const countOutside = [
  `  (Smalltalk globals at: #IceRepository ifAbsent: [ nil ]) ifNotNil: [ :class |`,
  `    class registry do: [ :each |`,
  `      (placeOf value: each) ifNotNil: [ :location |`,
  `        (inside value: location) ifFalse: [`,
  `          location isDirectory`,
  `            ifTrue: [ elsewhere := elsewhere + 1 ]`,
  `            ifFalse: [ missing := missing + 1 ] ] ] ] ].`,
].join("\n");

const forgetNewClones = (clonesAt?: string) => [
  `  (Smalltalk globals at: #IceRepository ifAbsent: [ nil ]) ifNotNil: [ :class |`,
  `    (class registry reject: [ :each | repositoriesBefore includes: each ]) do: [ :each |`,
  `      | location |`,
  `      location := [ each location ifNotNil: [ :place | place asFileReference ] ]`,
  `        on: Error do: [ :error | nil ].`,
  clonesAt === undefined
    ? `      (location isNil or: [ FileLocator imageDirectory asFileReference contains: location ]) ifTrue: [`
    : `      (location isNil or: [ { FileLocator imageDirectory asFileReference. ${smalltalkPath(clonesAt)} asFileReference } anySatisfy: [ :place | place contains: location ] ]) ifTrue: [`,
  `        class registry remove: each ifAbsent: [ ].`,
  `        location ifNotNil: [ clones add: location fullName ] ] ] ].`,
].join("\n");

const statusLines = [
  `    stream nextPutAll: 'status=ok'; cr;`,
  `      nextPutAll: 'telemetry=';`,
  `      nextPutAll: (((Smalltalk globals at: #MCP) canUnderstand: #useOpenTelemetryObservability)`,
  `        ifTrue: [ 'on' ] ifFalse: [ 'off' ]); cr.`,
].join("\n");

/**
 * Has Iceberg clone into this directory: it is where repositories are shared
 * for the time of the load, and sharing, which `ownClones` turned off, is on.
 */
function cloneInto(dir: string): string {
  return [
    `  (Smalltalk globals at: #IceLibgitRepository ifAbsent: [ nil ]) ifNotNil: [ :class |`,
    `    ((class respondsTo: #shareRepositoriesBetweenImages:) and: [ class classVarNames includes: #SharedRepositoriesLocation ]) ifTrue: [`,
    `      sharedLocation := { class classVarNamed: #SharedRepositoriesLocation }.`,
    `      class classVarNamed: #SharedRepositoriesLocation put: ${smalltalkPath(dir)} asFileReference.`,
    `      class shareRepositoriesBetweenImages: true ] ].`,
  ].join("\n");
}

/** Puts back what `cloneInto` changed. */
const cloneAsBefore = [
  `  sharedLocation ifNotNil: [`,
  `    (Smalltalk globals at: #IceLibgitRepository)`,
  `      classVarNamed: #SharedRepositoriesLocation put: sharedLocation first;`,
  `      shareRepositoriesBetweenImages: false ].`,
].join("\n");

function scriptLoad({ script, localLink }: { script: string; localLink?: string }): string {
  const fileIn = `  ${smalltalkPath(script)} asFileReference fileIn.`;
  return localLink === undefined ? fileIn : [useLocalLink(localLink), fileIn, localLinkUnused].join("\n");
}

function pinLoad(source: PinSource): string {
  const repository = pharoMcpRepository(source.version);
  return [
    ...(source.clonesAt === undefined ? [] : [cloneInto(source.clonesAt)]),
    `  Metacello new`,
    `    githubUser: ${smalltalkString(repository.githubUser)} project: ${smalltalkString(repository.project)} commitish: ${smalltalkString(repository.commitish)} path: ${smalltalkString(repository.path)};`,
    `    baseline: ${smalltalkString(repository.baseline)};`,
    source.telemetry ? `    load: #( 'default' 'Telemetry' ).` : `    load.`,
    ...(source.telemetry
      ? [
          `  (Smalltalk globals at: #MCP ifAbsent: [ nil ]) ifNotNil: [ :class |`,
          `    (class canUnderstand: #useOpenTelemetryObservability)`,
          `      ifFalse: [ Error signal: 'MCP has no OpenTelemetry backend after loading its Telemetry group.' ] ].`,
        ]
      : []),
    ...(source.clonesAt === undefined ? [] : [cloneAsBefore]),
  ].join("\n");
}

/**
 * Has a VM on Windows write its report in `crash.dmp` when it crashes, as one
 * on Linux and macOS does. By itself it writes none at its own log level, and
 * from the level of warnings on it writes one for each exception, also those
 * a library handles, and prints its warnings among what the image prints. So
 * the function that writes the report is given to Windows as the one to call
 * for an exception that nothing handled. An image or a VM without what this
 * needs starts all the same.
 */
const reportCrashes = `  Smalltalk os isWindows ifTrue: [
    [ | class report definition |
      class := [ :name | Smalltalk globals at: name ].
      report := (class value: #ExternalAddress) loadSymbol: 'printCrashDebugInformation' from: 'PharoVMCore.dll'.
      definition := (class value: #TFFunctionDefinition)
        parameterTypes: { (class value: #TFBasicType) pointer }
        returnType: (class value: #TFBasicType) pointer.
      (class value: #TFSameThreadRunner) uniqueInstance
        invokeFunction: ((class value: #TFExternalFunction)
          name: 'SetUnhandledExceptionFilter'
          moduleName: 'kernel32.dll'
          definition: definition)
        withArguments: { report } ]
      on: Error
      do: [ :error | nil ] ].`;

/**
 * Has the server of the MCP just started log no connection, only what Zinc
 * logs at level 2: its start, its stop and the requests. Zinc logs a
 * connection closed at level 3, and fails to print it when the socket is dead
 * and has no address. An image saved while a host was connected closes such
 * connections as it opens. If it prints Zinc's log, that failure ended it
 * before it ran any script, so neither it nor a copy of it could start.
 */
const quietConnections = `[ :served |
    [ (Smalltalk globals at: #ZnServer) managedServers do: [ :each |
        each port = served port ifTrue: [ each logLevel: 2 ] ] ]
      on: Error do: [ :error | nil ] ]`;

/**
 * Writes the commits the image has the code of its projects from, for PLexus
 * to compare a checkout with: Pharo registers each project it is built from
 * with its commit, without a clone. One loaded since from a clone comes first.
 */
const tellCommits = `  [ (Smalltalk globals at: #IceRepository ifAbsent: [ nil ]) ifNotNil: [ :class |
    | commits |
    commits := OrderedCollection new.
    { [ :each | each location notNil ]. [ :each | each location isNil ] } do: [ :kind |
      (class registry select: kind) do: [ :each |
        [ commits add: each workingCopy referenceCommit id asString ] on: Error do: [ :error | nil ] ] ].
    (dir / 'commits') ensureDelete; writeStreamDo: [ :stream |
      commits do: [ :each | stream nextPutAll: each; cr ] ] ] ] on: Error do: [ :error | nil ].`;

/** How many times the log takes a same error of a process in one run of an image, and how many it takes in all. */
const [sameLogged, allLogged] = [3, 50];
/** How many different failures wait to be told in an answer. The others are only counted. */
const failuresKept = 5;
/** How many errors a process that ends may meet in its `ensure:` blocks before it is stopped where it is. */
const endingErrors = 10;

/**
 * Keeps the image when a process of it fails. Pharo quits a headless image on
 * an error that no handler takes, whatever process it is in: what does it is
 * the system's error handler, by `quitFrom:withMessage:`. The one in place is
 * replaced by one of its own class with that method alone changed, which logs
 * the error as Pharo does, ends the process, and writes the failure in
 * `process-failures.json` for PLexus to tell. The class is anonymous, in no
 * package, and its superclass does not list it: Pharo, which picks its handler
 * among the subclasses, never finds it.
 *
 * - An error at the timing priority still quits: nothing in the image waits
 *   or wakes without the process that runs the delays.
 * - The process ends as `Process>>terminate` ends it, its `ensure:` blocks run.
 *   One that fails too is left there, and those after it still run.
 * - Morphic's process is started again, and so is the MCP server when it no
 *   longer takes calls. An image whose server cannot start again quits.
 * - The log takes a same error a few times, and a bounded number in all.
 * - The file holds the failures of this run and counts them. Only the image
 *   writes it, and only PLexus writes what it told of it, in
 *   `process-failures-told.json`: with no file that both change, no failure is
 *   lost or told twice. The image forgets what was told once it needs the room.
 *   A failure that it could not write is written at the next try.
 * - Pharo puts its own handler back at each save, and as an image opens. So
 *   the handler is put in place again after a save, by a process that goes on
 *   for this run of the image only: one saved then opened by a person, or
 *   without PLexus, has nothing of this left and quits as Pharo does. Its
 *   priority is the highest at which a failed process ends alone, so that no
 *   such process delays it.
 * - A handler with no such method, as an image with a window has, is left.
 */
const outliveErrors = `  run := Smalltalk session.
  runName := DateAndTime now printString.
  failures := OrderedCollection new.
  others := 0.
  ids := 0.
  untold := false.
  logged := Dictionary new.
  loggedInAll := 0.
  failed := false.
  ending := IdentityDictionary new.
  access := Mutex new.
  oneLine := [ :text :size |
    | line |
    line := (text asString copyReplaceAll: String cr with: ' ') copyReplaceAll: String lf with: ' '.
    line size > size ifTrue: [ (line first: size - 3) , '...' ] ifFalse: [ line ] ].
  tell := [
    | draft |
    draft := dir / 'process-failures.json.tmp'.
    draft ensureDelete.
    draft writeStreamDo: [ :stream |
      stream nextPutAll: ((Smalltalk globals at: #STONJSON) toString: (Dictionary new
        at: 'run' put: runName;
        at: 'failures' put: failures asArray;
        at: 'others' put: others;
        yourself)) ].
    (dir / 'process-failures.json') ensureDelete.
    draft renameTo: 'process-failures.json'.
    untold := false ].
  forget := [
    | told |
    told := (Smalltalk globals at: #STONJSON) fromString: (dir / 'process-failures-told.json') contents.
    (told at: 'run') = runName ifTrue: [
      failures removeAllSuchThat: [ :each |
        ((told at: 'times') at: (each at: 'id') ifAbsent: [ 0 ]) = (each at: 'times') ] ] ].
  note := [ :context :message |
    | process error frames times failure |
    process := Processor activeProcess.
    error := oneLine value: message value: 300.
    frames := OrderedCollection new.
    [ | frame text |
      frame := context.
      [ frame isNil or: [ frames size = 10 ] ] whileFalse: [
        text := frame printString.
        (text beginsWith: '[') ifTrue: [
          text := '[ ]' , (text allButFirst: (text findLastOccurrenceOfString: ' in ' startingAt: 1) - 1) ].
        frames add: (oneLine value: text value: 200).
        frame := frame sender ] ] on: Error do: [ :ignored | nil ].
    times := (logged at: error ifAbsent: [ 0 ]) + 1.
    failure := failures detect: [ :each | (each at: 'error') = error ] ifNone: [ nil ].
    (failure isNil and: [ failures size = ${failuresKept} ]) ifTrue: [ forget on: Error do: [ :ignored | nil ] ].
    (failure isNil and: [ failures size < ${failuresKept} ]) ifTrue: [
      ids := ids + 1.
      failure := failures add: (Dictionary new
        at: 'id' put: ids printString;
        at: 'error' put: error;
        at: 'times' put: 0;
        yourself) ].
    failure
      ifNil: [ others := others + 1 ]
      ifNotNil: [
        failure
          at: 'process' put: (oneLine value: process name value: 100);
          at: 'priority' put: process priority;
          at: 'frames' put: frames asArray;
          at: 'times' put: (failure at: 'times') + 1 ].
    untold := true.
    tell on: Error do: [ :ignored | nil ].
    (times <= ${sameLogged} and: [ loggedInAll < ${allLogged} ]) ifTrue: [
      loggedInAll := loggedInAll + 1.
      logged at: error put: times.
      Smalltalk logError: (message asString first: (message asString size min: 2000)) inContext: context.
      Smalltalk logDuring: [ :stream |
        stream nextPutAll: 'PLexus ended the process that failed, and kept the image.'.
        times = ${sameLogged} ifTrue: [ stream nextPutAll: ' It logs this error no more.' ].
        stream cr; cr ] ] ].
  outlives := [ :context :message |
    | process times protected |
    (Smalltalk session ~~ run or: [ Processor activePriority >= Processor timingPriority ])
      ifTrue: [ false ]
      ifFalse: [
        [ access critical: [ note value: context value: message ] ] on: Error do: [ :ignored | nil ].
        failed := true.
        process := Processor activeProcess.
        times := access critical: [
          ending keys do: [ :each | each isTerminated ifTrue: [ ending removeKey: each ] ].
          ending at: process put: (ending at: process ifAbsent: [ 0 ]) + 1 ].
        times = 1 ifTrue: [ process terminate ].
        protected := context.
        [ protected isNil or: [ protected sender notNil and: [
          #(ensure: ifCurtailed: unwindForTermination unwindTo: resume:through:) includes: protected sender selector ] ] ]
          whileFalse: [ protected := protected sender ].
        (protected isNil or: [ times > ${endingErrors} ]) ifTrue: [ process suspend ].
        protected return: nil ] ].
  outlive := [ :holder :getter :setter |
    | current class handler |
    current := holder perform: getter.
    ((current respondsTo: #quitFrom:withMessage:) and: [ current class isAnonymous not ]) ifTrue: [
      class := current class newAnonymousSubclass.
      current class removeSubclass: class.
      class addSelectorSilently: #quitFrom:withMessage: withMethod: (class compiler compile: 'quitFrom: aContext withMessage: aString
	((Smalltalk globals at: #PLexusOutlives ifAbsent: [ nil ])
		ifNil: [ false ]
		ifNotNil: [ :outlives | outlives value: aContext value: aString ])
			ifFalse: [ super quitFrom: aContext withMessage: aString ]').
      handler := class basicNew.
      1 to: current class instSize do: [ :index | handler instVarAt: index put: (current instVarAt: index) ].
      holder perform: setter with: handler ] ].
  outliveAll := [
    (Smalltalk globals at: #ErrorHandler ifAbsent: [ nil ])
      ifNil: [ outlive value: UIManager value: #default value: #default: ]
      ifNotNil: [ :holder |
        (holder respondsTo: #defaultErrorHandler:)
          ifTrue: [ outlive value: holder value: #defaultErrorHandler value: #defaultErrorHandler: ]
          ifFalse: [ outlive value: holder value: #default value: #default: ] ] ].
  mend := [
    [ (Smalltalk globals at: #MorphicUIManager ifAbsent: [ nil ]) ifNotNil: [ :class |
      (class uiProcess notNil and: [ class uiProcess isTerminated ])
        ifTrue: [ class new spawnNewProcess ] ] ] on: Error do: [ :error | nil ].
    ((mcp respondsTo: #isListening) and: [ mcp isListening not ]) ifTrue: [ mcp start. quiet value: mcp ] ].
  Smalltalk globals at: #PLexusOutlives put: outlives.
  [ outliveAll value ] on: Error do: [ :error | nil ].
  [ [ (Delay forMilliseconds: 500) wait. Smalltalk session == run ] whileTrue: [
    [ outliveAll value ] on: Error do: [ :error | nil ] ] ]
    forkAt: Processor timingPriority - 1
    named: 'PLexus error handler'.`;

/**
 * Start this image's MCP server and say where it listens. The same text for
 * every image, but for whether telemetry is asked and the link the image has to
 * its local directory: everything else it needs it finds from the image's own
 * directory.
 *
 * Port 0 asks the system for a free port; the file names the port bound and
 * the pid that bound it, written under another name and renamed so that a
 * reader never sees half of it. The status file says first of all that the
 * script was reached, for a VM that hangs before it to be told from a start
 * that is slow. The pid is `LibC>>#getpid`'s where the image
 * has it, else `LibC>>#currentProcessId`'s, which Pharo 9 and 10 have. It never
 * saves the image.
 *
 * With telemetry, a server that has an OpenTelemetry backend is switched to
 * it before it starts; one without is started as it is, and a backend that
 * fails to switch leaves it so too. The file says whether the server records
 * through OpenTelemetry (`telemetry=on`), and when not, why
 * (`telemetry.reason`, `telemetry.detail`): see `TelemetryOffReason`.
 *
 * The commits of the image's projects are written before it says where it
 * listens, see `tellCommits`.
 */
export function startScript(options: { telemetry?: boolean; localLink?: string } = {}): string {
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
| dir status mcp quiet port pid endpoint temporary telemetry failure records run failures others logged loggedInAll failed ending access runName ids untold oneLine tell forget note outlives outlive outliveAll mend |
dir := FileLocator imageDirectory asFileReference / 'plexus'.
status := dir / 'start-status.properties'.
[
  status ensureDelete.
  status writeStreamDo: [ :stream | stream nextPutAll: 'status=reached'; cr ].
${reportCrashes}
${options.localLink === undefined ? "" : `${useLocalLink(options.localLink)}\n`}  (dir / 'on-start') exists ifTrue: [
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
  quiet := ${quietConnections}.
  quiet value: mcp.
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
${tellCommits}
${outliveErrors}
  endpoint ensureDelete.
  temporary renameTo: endpoint basename ]
    on: Error
    do: [ :error |
${failureWriter("status", "      ")}
      Smalltalk exitFailure ].
[ (Delay forMilliseconds: 500) wait. Smalltalk session == run ] whileTrue: [
  untold ifTrue: [ [ access critical: tell ] on: Error do: [ :error | nil ] ].
  failed ifTrue: [
    failed := false.
    mend on: Error do: [ :error |
      Smalltalk logError: 'The MCP server did not start again: ' , error description inContext: error signalerContext.
      Smalltalk exitFailure ] ] ].
(Smalltalk globals at: #PLexusOutlives ifAbsent: [ nil ]) == outlives
  ifTrue: [ Smalltalk globals removeKey: #PLexusOutlives ].
Semaphore new wait.
`;
}
