import { describe, expect, it } from "vitest";
import { prepareScript, startScript as startScriptFor } from "../../src/images/scripts.js";

describe("the preparation script", () => {
  it("loads the pinned release and forgets the repositories it registered", () => {
    const source = prepareScript({ kind: "pin", version: "3.7.0" });

    expect(source).toContain(
      [
        "  Metacello new",
        "    githubUser: 'Evref-BL' project: 'MCP' commitish: 'v3.7.0' path: 'src';",
        "    baseline: 'MCP';",
        "    load.",
      ].join("\n"),
    );
    expect(source).toContain("(class registry reject: [ :each | repositoriesBefore includes: each ]) do: [ :each |");
    expect(source).toContain("Smalltalk snapshot: true andQuit: true");
    expect(source).toContain("Smalltalk exitFailure");
  });

  it("forgets only the repositories whose clone is in the image's directory, and names those clones in its status", () => {
    const source = prepareScript({ kind: "pin", version: "3.7.0" });
    const order = [
      "repositoriesBefore := ",
      "Metacello new",
      "(location isNil or: [ FileLocator imageDirectory asFileReference contains: location ]) ifTrue: [",
      "class registry remove: each ifAbsent: [ ].",
      "location ifNotNil: [ clones add: location fullName ]",
      "clones do: [ :each | stream nextPutAll: 'clone='; nextPutAll: each; cr ]",
      "Smalltalk snapshot: true andQuit: true",
    ].map((part) => source.indexOf(part));

    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it("clones github:// repositories over HTTPS before it loads anything, a script's included", () => {
    for (const source of [prepareScript({ kind: "pin", version: "3.7.0" }), prepareScript({ kind: "script", script: "/load.st" })]) {
      const setting = source.indexOf("(class respondsTo: #remoteTypeSelector:) ifTrue: [ class remoteTypeSelector: #httpsUrl ]");
      expect(setting).toBeGreaterThan(0);
      expect(setting).toBeLessThan(Math.max(source.indexOf("Metacello new"), source.indexOf("fileIn.")));
      expect(setting).toBeLessThan(source.indexOf("snapshot: true"));
    }
  });

  it("loads the Telemetry group beside the default one when asked, and checks MCP got its backend", () => {
    const source = prepareScript({ kind: "pin", version: "3.8.0", telemetry: true });

    expect(source).toContain("    baseline: 'MCP';\n    load: #( 'default' 'Telemetry' ).\n");
    expect(source).toContain("(class canUnderstand: #useOpenTelemetryObservability)");
    expect(source).not.toContain("    load.");
    expect(prepareScript({ kind: "pin", version: "3.8.0" })).not.toContain("'Telemetry'");
  });

  it("says in its status whether MCP has its OpenTelemetry backend, whatever loaded it", () => {
    for (const source of [prepareScript({ kind: "pin", version: "3.8.0" }), prepareScript({ kind: "script", script: "/load.st" })]) {
      expect(source).toContain("nextPutAll: 'status=ok'; cr;\n      nextPutAll: 'telemetry=';");
      expect(source).toContain("((Smalltalk globals at: #MCP) canUnderstand: #useOpenTelemetryObservability)");
    }
  });

  it("files a script in instead, and keeps what it registered", () => {
    const source = prepareScript({ kind: "script", script: "C:\\work\\it's\\load.st" });

    expect(source).toContain("  'C:/work/it''s/load.st' asFileReference fileIn.");
    expect(source).not.toContain("Metacello");
    expect(source).not.toContain("registry reject:");
    expect(source).toContain("clones := OrderedCollection new.");
  });
});

describe("the preparation of a copy", () => {
  const copy = (script?: string, more: { attaches?: { name: string; location: string; packages: string[] } } = {}) =>
    prepareScript({
      kind: "copy",
      sources: ["/images/It's", "/private/images/It's"],
      pin: { version: "3.7.0" },
      ...(script === undefined ? {} : { script }),
      ...(more.attaches === undefined ? {} : { attaches: more.attaches }),
    });
  const inOrder = (source: string, parts: string[]) => {
    const order = parts.map((part) => source.indexOf(part));
    expect(order.every((index) => index >= 0), parts.find((part) => !source.includes(part))).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  };

  it("points the clones of the directory copied at the copy's, as given or as its real path, and keeps the others there with no location", () => {
    const source = copy();
    expect(source).toContain("sources := { '/images/It''s' asFileReference. '/private/images/It''s' asFileReference }.");
    inOrder(source, [
      "(sources detect: [ :one | one = location or: [ one contains: location ] ] ifNone: [ nil ])",
      "ifNotNil: [ :copied | here resolve: (location relativeTo: copied) ]",
      "(links detect: [ :one | one contains: location ] ifNone: [ nil ])",
      "ifNotNil: [ :link | FileLocator localDirectory resolve: (location relativeTo: link) ] ] ].",
      "links := {  }.",
      "ownLinks := {  }.",
      "class registry copy do: [ :each |",
      "(copiedAt value: location) ifNotNil: [ :target |",
      // A clone left out of the copy, or a worktree whose .git is another's, would have the copy write the image copied.
      "(target / '.git') isDirectory",
      "ifTrue: [ each location: target ]",
      "ifFalse: [ each location: nil ] ] ] ] ].",
      "repositoriesBefore := ",
    ]);
  });

  it("forgets the repository named like the one attached once started, or at its place, keeps one holding its packages with no location, and names their clone in the copy to delete", () => {
    expect(copy()).not.toContain("each name =");
    const source = copy(undefined, { attaches: { name: "it's-project", location: "/work/it's-task", packages: ["It's-Core", "It's-Tests"] } });
    inOrder(source, [
      "class registry copy do: [ :each |",
      "packages := #( 'It''s-Core' 'It''s-Tests' ).",
      "named := each name = 'it''s-project'",
      "or: [ (placeOf value: each) = '/work/it''s-task' asFileReference ].",
      "([ each workingCopy packageNames ] on: Error do: [ :error | #() ])",
      "anySatisfy: [ :package | packages includes: package asString ] ]) ifTrue: [",
      "(here contains: place) ifTrue: [ clones add: place fullName ] ].",
      "ifTrue: [ class registry remove: each ifAbsent: [ ] ]\n          ifFalse: [ each location: nil ] ] ] ].",
      "repositoriesBefore := ",
    ]);
    expect(copy(undefined, { attaches: { name: "bare", location: "/work/bare", packages: [] } })).toContain("packages := #(  ).");
  });

  it("sets the repositories not in the copy aside while the pinned MCP loads, and puts them back in their order once its clones are forgotten", () => {
    inOrder(copy(), [
      "aside := #().",
      "inside := [ :location | location = here or: [ (here contains: location) or: [ ownLinks anySatisfy: [ :one | one contains: location ] ] ] ].",
      "(Smalltalk globals includesKey: #MCP) ifFalse: [",
      "order := class registry copy.",
      // One with no location too: Metacello forgets one of a project's name that has no clone.
      "aside := order reject: [ :each | (placeOf value: each) ifNil: [ false ] ifNotNil: [ :location | inside value: location ] ].",
      "aside do: [ :each | class registry remove: each ifAbsent: [ ] ] ].",
      "Metacello new",
      "loaded := true ].",
      "(class registry reject: [ :each | repositoriesBefore includes: each ]) do: [ :each |",
      "class registry removeAll: now.",
      "(order select: [ :each | (aside includes: each) or: [ now includes: each ] ]) do: [ :each | class registry add: each ].",
      "(now reject: [ :each | order includes: each ]) do: [ :each | class registry add: each ] ] ].",
      "Smalltalk snapshot: true andQuit: true",
    ]);
    // A script loads what it says, with the repositories the image has.
    expect(copy("/load.st")).not.toContain("aside := class registry");
  });

  it("counts the repositories it kept whose clone is outside the copy, elsewhere or nowhere here, once they are back", () => {
    inOrder(copy(undefined, { attaches: { name: "it's-project", location: "/work/it's-task", packages: [] } }), [
      "each name = 'it''s-project'",
      "Metacello new",
      "class registry removeAll: now.",
      "(inside value: location) ifFalse: [",
      "location isDirectory",
      "ifTrue: [ elsewhere := elsewhere + 1 ]",
      "ifFalse: [ missing := missing + 1 ]",
      "stream nextPutAll: 'repositories.elsewhere='; nextPutAll: elsewhere printString; cr.",
      "stream nextPutAll: 'repositories.missing='; nextPutAll: missing printString; cr.",
    ]);
  });

  it("turns sharing off and clones over HTTPS only while MCP loads, and puts the image's own settings back before it saves unless a script set them", () => {
    for (const source of [copy(), copy("/load.st")]) {
      inOrder(source, [
        "remoteType := (Smalltalk globals at: #Iceberg ifAbsent: [ nil ]) ifNotNil: [ :class |",
        "(class respondsTo: #remoteTypeSelector) ifTrue: [ class remoteTypeSelector ] ].",
        "class remoteTypeSelector: #httpsUrl",
        "shared := (Smalltalk globals at: #IceLibgitRepository ifAbsent: [ nil ]) ifNotNil: [ :class |",
        "(class respondsTo: #shareRepositoriesBetweenImages) ifTrue: [ class shareRepositoriesBetweenImages ] ].",
        "shareRepositoriesBetweenImages: false",
        source.includes("fileIn.") ? "fileIn." : "Metacello new",
        "(Smalltalk globals at: #IceLibgitRepository) shareRepositoriesBetweenImages\n      ifFalse: [ (Smalltalk globals at: #IceLibgitRepository) shareRepositoriesBetweenImages: shared ] ].",
        "(Smalltalk globals at: #Iceberg) remoteTypeSelector = #httpsUrl\n      ifTrue: [ (Smalltalk globals at: #Iceberg) remoteTypeSelector: remoteType ] ].",
        "Smalltalk snapshot: true andQuit: true",
      ]);
    }
  });

  it("stops the servers saved running, and makes a local directory and package cache in the directory copied the copy's, before anything else", () => {
    const source = copy();
    inOrder(source, [
      "class managedServers copy do: [ :each | [ each stop ] on: Error do: [ :error | nil ] ]",
      "here := FileLocator imageDirectory asFileReference.",
      "(class classVarNamed: #UserLocalDirectory) ifNotNil: [ :given |",
      "(copiedAt value: given asFileReference)",
      "ifNil: [ local := given ]",
      "put: (target = (here / 'pharo-local') ifTrue: [ nil ] ifFalse: [ target ]) ] ] ] ].",
      "([ class cacheDirectory asFileReference ] on: Error do: [ :error | nil ]) ifNotNil: [ :cache |",
      "(copiedAt value: cache) ifNotNil: [ :target | class reset ] ] ].",
      "shareRepositoriesBetweenImages: false",
      "class registry copy do: [ :each |",
      "Smalltalk snapshot: true andQuit: true",
    ]);
  });

  it("keeps a local directory elsewhere, the user's setting, but loads the pinned MCP into the copy's own and puts it back once that load's clones are forgotten", () => {
    inOrder(copy(), [
      "ifNil: [ local := given ]",
      "aside do: [ :each | class registry remove: each ifAbsent: [ ] ] ].",
      "local ifNotNil: [ (Smalltalk globals at: #SystemResolver) classVarNamed: #UserLocalDirectory put: nil ].",
      "Metacello new",
      "(class registry reject: [ :each | repositoriesBefore includes: each ]) do: [ :each |",
      "(loaded and: [ local notNil ])\n    ifTrue: [ (Smalltalk globals at: #SystemResolver) classVarNamed: #UserLocalDirectory put: local ].",
      "class registry removeAll: now.",
      "(inside value: location) ifFalse: [",
    ]);
    expect(copy("/load.st")).not.toContain("local ifNotNil:");
  });

  it("refuses an MCP older than 2.0.0, which never says the port it serves on", () => {
    const source = copy();
    expect(source).toContain("class includesSelector: #initializeServerSocket");
    expect(source).toContain("nextPutAll: 'status=refused'");
    expect(source).toContain("'message=its MCP is older than 2.0.0");
    expect(source.indexOf("#initializeServerSocket")).toBeLessThan(source.indexOf("Metacello new"));
  });

  it("loads the pinned MCP only when the image has none, forgets that load's clones, and says which MCP it holds", () => {
    const source = copy();
    const order = [
      "(Smalltalk globals includesKey: #MCP) ifFalse: [",
      "commitish: 'v3.7.0'",
      "loaded := true ].",
      "loaded ifTrue: [",
      "(class registry reject: [ :each | repositoriesBefore includes: each ]) do: [ :each |",
      "nextPutAll: 'mcp.loaded='; nextPutAll: loaded printString",
      "((Smalltalk globals at: #MCP) class includesSelector: #version) ifTrue: [",
      "Smalltalk snapshot: true andQuit: true",
    ].map((part) => source.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it("files a script in instead of that load", () => {
    const source = copy("/load.st");
    expect(source).toContain("  '/load.st' asFileReference fileIn.");
    expect(source).not.toContain("Metacello new");
    expect(source).toContain("shareRepositoriesBetweenImages: false");
  });
});

describe("the user's stored settings", () => {
  const off = "(class respondsTo: #shareRepositoriesBetweenImages:) ifTrue: [ class shareRepositoriesBetweenImages: false ]";

  it("cannot make a build clone into the location the user's images share, a script's included", () => {
    for (const source of [prepareScript({ kind: "pin", version: "3.7.0" }), prepareScript({ kind: "script", script: "/load.st" })]) {
      const setting = source.indexOf(off);
      expect(setting).toBeGreaterThan(source.indexOf("[\n"));
      expect(setting).toBeLessThan(source.indexOf("repositoriesBefore := "));
      expect(setting).toBeLessThan(Math.max(source.indexOf("Metacello new"), source.indexOf("fileIn.")));
    }
  });

  it("leave a started image sharing repositories when they say so", () => {
    expect(startScriptFor()).not.toContain("shareRepositoriesBetweenImages");
    expect(startScriptFor({ telemetry: true })).not.toContain("shareRepositoriesBetweenImages");
  });
});

describe("the start script", () => {
  const startScript = startScriptFor();

  it("is the same for every image: it finds everything from the image's directory", () => {
    expect(startScript).toContain("dir := FileLocator imageDirectory asFileReference / 'plexus'.");
    expect(startScript).not.toMatch(/'\/|'[A-Z]:/);
  });

  it("says that it was reached, files in the every-start script, then starts MCP on a free port and says where", () => {
    const order = [
      "nextPutAll: 'status=reached'",
      "'SetUnhandledExceptionFilter'",
      "(dir / 'on-start') exists",
      "(Smalltalk globals includesKey: #MCP)",
      "#PLexusMCPServer ifAbsent:",
      "ifTrue: [ libc getpid ]",
      "ifFalse: [ libc currentProcessId ]",
      "mcp port: 0.",
      "Smalltalk globals at: #PLexusMCPServer put: mcp.",
      "temporary renameTo: endpoint basename",
      "Smalltalk exitFailure",
      "Semaphore new wait.",
    ].map((part) => startScript.indexOf(part));

    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(startScript).not.toContain("snapshot");
  });

  it("switches the server to OpenTelemetry before it starts only with telemetry, and only when it can", () => {
    const enrolled = startScriptFor({ telemetry: true });
    const order = [
      "mcp := (Smalltalk globals at: #MCP) new.",
      "telemetry := 'no-backend'.",
      "(mcp respondsTo: #useOpenTelemetryObservability) ifTrue: [",
      "telemetry := [ mcp useOpenTelemetryObservability. nil ]",
      "'switch-failed' ] ].",
      "mcp port: 0.",
    ].map((part) => enrolled.indexOf(part));

    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(startScript).not.toContain("useOpenTelemetryObservability");
    expect(startScript).toContain("  telemetry := 'not-asked'.\n  mcp port: 0.");
    expect(enrolled.replace(/  telemetry := 'no-backend'\.\n[\s\S]*?'switch-failed' \] \]\.\n/, "  telemetry := 'not-asked'.\n")).toBe(
      startScript,
    );
  });

  it("has a process that fails end alone once the script did its work, and in this run of the image only", () => {
    const order = [
      "run := Smalltalk session.",
      "(Smalltalk session ~~ run or: [ Processor activePriority >= Processor timingPriority ])",
      "process terminate",
      "current class isAnonymous not",
      "current class removeSubclass: class.",
      "super quitFrom: aContext withMessage: aString",
      "Smalltalk globals at: #PLexusOutlives put: outlives.",
      "[ outliveAll value ] on: Error do: [ :error | nil ] ] ]\n    forkAt: Processor timingPriority - 1",
      "endpoint ensureDelete.\n  temporary renameTo: endpoint basename ]",
      "on: Error\n    do: [ :error |",
      "Smalltalk exitFailure ].\n[ (Delay forMilliseconds: 500) wait. Smalltalk session == run ] whileTrue: [",
      "Smalltalk globals removeKey: #PLexusOutlives",
      "Semaphore new wait.",
    ].map((part) => startScript.indexOf(part));

    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it("has the server it starts log no closed connection, which Zinc cannot always print, each time it starts it", () => {
    expect(startScript).toContain(
      "[ (Smalltalk globals at: #ZnServer) managedServers do: [ :each |\n        each port = served port ifTrue: [ each logLevel: 2 ] ] ]\n      on: Error do: [ :error | nil ] ]",
    );
    expect(startScript).toMatch(/\n  mcp start\.\n  quiet := [^]*?\.\n  quiet value: mcp\.\n/);
    expect(startScript).toContain("ifTrue: [ mcp start. quiet value: mcp ]");
    expect(startScript.match(/mcp start\b/g)).toHaveLength(2);
  });

  it("writes the commits its projects were registered with, those with a clone first, before it says where it listens, and starts without them", () => {
    const order = [
      "mcp start.",
      "{ [ :each | each location notNil ]. [ :each | each location isNil ] } do: [ :kind |",
      "[ commits add: each workingCopy referenceCommit id asString ] on: Error do: [ :error | nil ]",
      "(dir / 'commits') ensureDelete; writeStreamDo: [ :stream |",
      "nextPutAll: each; cr ] ] ] ] on: Error do: [ :error | nil ].",
      "temporary renameTo: endpoint basename",
    ].map((part) => startScript.indexOf(part));

    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it("says in the endpoint file whether the server records through OpenTelemetry, and why not", () => {
    const order = [
      "Smalltalk globals at: #PLexusMCPServer put: mcp.",
      "records := [",
      "mcp observability isKindOf: backend",
      "stream nextPutAll: 'path=/'; cr.",
      "ifTrue: [ stream nextPutAll: 'telemetry=on'; cr ]",
      "stream nextPutAll: 'telemetry=off'; cr.",
      "nextPutAll: 'telemetry.reason='; nextPutAll: reason",
      "nextPutAll: 'telemetry.detail='; nextPutAll: (text first: (text size min: 300))",
      "temporary renameTo: endpoint basename",
    ].map((part) => startScript.indexOf(part));

    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });
});
