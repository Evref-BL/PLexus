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
  const copy = (script?: string, more: { attaches?: string } = {}) =>
    prepareScript({
      kind: "copy",
      sources: ["/images/It's", "/private/images/It's"],
      pin: { version: "3.7.0" },
      ...(script === undefined ? {} : { script }),
      ...(more.attaches === undefined ? {} : { attaches: more.attaches }),
    });

  it("points the clones of the directory copied at the copy's, as given or as its real path, and keeps the others as they were", () => {
    const source = copy();
    expect(source).toContain("sources := { '/images/It''s' asFileReference. '/private/images/It''s' asFileReference }.");
    expect(source).toContain("copied := sources detect: [ :one | one = location or: [ one contains: location ] ] ifNone: [ nil ].");
    expect(source).toContain("target := copied ifNotNil: [ here resolve: (location relativeTo: copied) ].");
    // A clone left out of the copy, or one whose .git is another's, keeps its location rather than being pointed at.
    expect(source).toContain("(target notNil and: [ (target / '.git') isDirectory ]) ifTrue: [ each location: target ] ] ] ].");
    expect(source).not.toContain("registry remove: each ifAbsent: [ ] ] ]");
    expect(source.indexOf("class registry copy do: [ :each |")).toBeLessThan(source.indexOf("repositoriesBefore := "));
  });

  it("counts the repositories it kept whose clone is outside the copy, elsewhere or nowhere here, once the attached one is gone", () => {
    const source = copy(undefined, { attaches: "it's-project" });
    const order = [
      "class registry copy do: [ :each |",
      "each name = 'it''s-project'",
      "(location notNil and: [ (here contains: location) not ]) ifTrue: [",
      "location isDirectory",
      "ifTrue: [ elsewhere := elsewhere + 1 ]",
      "ifFalse: [ missing := missing + 1 ]",
      "repositoriesBefore := ",
      "stream nextPutAll: 'repositories.elsewhere='; nextPutAll: elsewhere printString; cr.",
      "stream nextPutAll: 'repositories.missing='; nextPutAll: missing printString; cr.",
    ].map((part) => source.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it("turns sharing off only while MCP loads, and puts the image's own setting back before it saves", () => {
    const source = copy();
    const order = [
      "shared := (Smalltalk globals at: #IceLibgitRepository ifAbsent: [ nil ]) ifNotNil: [ :class |",
      "(class respondsTo: #shareRepositoriesBetweenImages) ifTrue: [ class shareRepositoriesBetweenImages ] ].",
      "shareRepositoriesBetweenImages: false",
      "Metacello new",
      "shared ifNotNil: [ (Smalltalk globals at: #IceLibgitRepository) shareRepositoriesBetweenImages: shared ].",
      "Smalltalk snapshot: true andQuit: true",
    ].map((part) => source.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it("stops the servers saved running, and makes the local directory and package cache the copy's, before anything else", () => {
    const source = copy();
    const order = [
      "class managedServers copy do: [ :each | [ each stop ] on: Error do: [ :error | nil ] ]",
      "class classVarNamed: #UserLocalDirectory put: nil",
      "(class respondsTo: #reset) ifTrue: [ class reset ]",
      "shareRepositoriesBetweenImages: false",
      "class registry copy do: [ :each |",
      "Smalltalk snapshot: true andQuit: true",
    ].map((part) => source.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it("forgets a repository named like the one attached once started, and names its clone in the copy to delete", () => {
    expect(copy()).not.toContain("each name =");
    const source = copy(undefined, { attaches: "it's-project" });
    const order = [
      "class registry copy do: [ :each |",
      "(class registry select: [ :each | each name = 'it''s-project' ]) do: [ :each |",
      "class registry remove: each ifAbsent: [ ].",
      "(here contains: place asFileReference) ifTrue: [ clones add: place asFileReference fullName ]",
      "repositoriesBefore := ",
    ].map((part) => source.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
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

  it("files in the every-start script, then starts MCP on a free port and says where", () => {
    const order = [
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
