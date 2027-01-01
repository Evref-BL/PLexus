import { Client } from "@modelcontextprotocol/client";
import {
  InMemoryTransport,
  LATEST_PROTOCOL_VERSION,
  type CallToolResult,
  type JSONRPCMessage,
  type Tool,
} from "@modelcontextprotocol/server";
import { context, propagation, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import * as texts from "../../src/answers/texts.js";
import { defaultPharoMcpVersion } from "../../src/config/pharoMcpVersion.js";
import { PlexusError } from "../../src/errors.js";
import type { CallSent, ImageEnd } from "../../src/images/end.js";
import type { LoggedError } from "../../src/images/logs.js";
import { scopeOfProject } from "../../src/images/names.js";
import type { CallEnd, SessionUse } from "../../src/images/sessions.js";
import { callWaitMs } from "../../src/forward/index.js";
import {
  createPlexusMcpServer,
  runPlexusMcpServer,
  sessionIdleMs,
  type Connection,
  type ForwardOptions,
  type ImagesApi,
  type PlexusMcpServerOptions,
} from "../../src/mcp/server.js";
import { imageCallBesideReleaseTools } from "../../src/mcp/imageCall.js";
import type { ReleaseTools } from "../../src/mcp/releaseTools.js";
import { sessionOf, withTraceContext } from "../../src/telemetry/trace.js";
import type { CreateOptions, Endpoint, ImageCall, ImageInfo, ImageSession, LaunchedVm, StartOptions, StopOptions } from "../../src/types.js";

/** Records what each test's spans are, through an SDK registered as an application registers one. */
function recordSpans(): { exporter: InMemorySpanExporter; end(): void } {
  const exporter = new InMemorySpanExporter();
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(
    new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
  );
  trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }));
  return {
    exporter,
    end: () => {
      trace.disable();
      propagation.disable();
      context.disable();
    },
  };
}

function servedSpans(exporter: InMemorySpanExporter) {
  return exporter.getFinishedSpans().filter((span) => span.kind === SpanKind.SERVER);
}

function row(
  name: string,
  state: { port?: number; running?: boolean; problem?: string; fields?: Partial<ImageInfo> } = {},
): ImageInfo {
  const running = state.running ?? state.port !== undefined;
  return {
    name,
    path: `/home/.plexus/profiles/images/Scope-${name}/Scope-${name}.image`,
    state: !running ? "stopped" : state.port !== undefined ? "running" : state.problem === undefined ? "starting" : "unreachable",
    running,
    pids: running ? [100] : [],
    ...(state.port === undefined ? {} : { endpoint: { url: `http://127.0.0.1:${state.port}/`, pid: 100 } }),
    ...(running && state.port === undefined && state.problem !== undefined ? { endpointProblem: state.problem } : {}),
    ...state.fields,
  };
}

/** The store takes names that differ only in case for one. */
function sameName(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

class FakeImages implements ImagesApi {
  readonly calls: Array<[string, ...unknown[]]> = [];
  constructor(public rows: ImageInfo[] = []) {}

  async templates() {
    this.calls.push(["templates"]);
    return [{ name: "Pharo 14.0 - 64bit", category: "Official distributions" }];
  }

  async list(name?: string) {
    this.calls.push(["list", name]);
    if (name === undefined) {
      return this.rows;
    }
    const found = this.rows.filter((each) => each.name === name);
    if (found.length === 0) {
      throw new PlexusError("no-such-image", texts.noSuchImage(name));
    }
    return found;
  }

  async create(name: string, given: CreateOptions) {
    const { onCreated, ...options } = given;
    this.calls.push(["create", name, options]);
    onCreated?.(`made ${name}`);
    // As the library does: no template is the current stable Pharo.
    return {
      ...row(name, {
        fields: { template: options.template ?? "Pharo 14.0 - 64bit (stable)", ...(options.disposable ? { disposable: true as const } : {}) },
      }),
      seconds: 1,
    };
  }

  /** When set, a start waits for it before it launches its VM. */
  beforeLaunch?: Promise<void>;
  /** Whether a start, once it launched its VM, waits for a stop of its image, which fails it as a kill of its VM would. */
  holdsStarts = false;
  private readonly startsHeld = new Map<string, () => void>();
  /** How each VM launched was ended by its pid, which a stop of a VM that runs does too. */
  readonly ended: string[] = [];

  /** The VM a start launches: of a disposable image when its create or its row says so. */
  private launch(name: string): LaunchedVm {
    let runs = true;
    const end = (how: string) => {
      if (!runs) return;
      runs = false;
      this.ended.push(`${name} ${how}`);
      this.startsHeld.get(name)?.();
      this.startsHeld.delete(name);
    };
    return {
      pid: 100,
      disposable:
        this.rows.some((each) => sameName(each.name, name) && each.disposable === true) ||
        this.calls.some(([method, created, options]) => method === "create" && created === name && (options as CreateOptions).disposable === true),
      imageIdentity: name,
      runs: () => runs,
      end: async () => end("asked to stop"),
      killNow: () => end("killed outright"),
    };
  }

  /** The one image each start was told to start, by its identity. */
  readonly startedOnly: Array<string | undefined> = [];

  async start(name: string, options?: StartOptions) {
    const { onLaunch, givenUp: _givenUp, imageIdentity, ...given } = options ?? {};
    this.startedOnly.push(imageIdentity);
    this.calls.push(["start", name, options === undefined ? undefined : given]);
    if (name === "broken") {
      throw new PlexusError("start-failed", "Image broken exited during start.");
    }
    if (this.rows.some((each) => sameName(each.name, name) && each.state === "running")) {
      return { name, pids: [100], endpoint: { url: "http://127.0.0.1:7001/", pid: 100 }, display: "headless" as const, seconds: 0, alreadyRunning: true as const };
    }
    await this.beforeLaunch;
    const vm = this.launch(name);
    onLaunch?.(vm);
    if (this.holdsStarts && vm.runs()) {
      await new Promise<void>((_resolve, reject) =>
        this.startsHeld.set(name, () => reject(new PlexusError("start-failed", `Image ${name} exited during start.`))),
      );
    }
    return { name, pids: [100], endpoint: { url: "http://127.0.0.1:7001/" }, display: options?.display ?? "headless", seconds: 2 };
  }

  async stop(name: string, options?: StopOptions) {
    this.calls.push(["stop", name, options]);
    await options?.launched?.end({});
    if (name === "unsaved") {
      throw new PlexusError("stopped-unsaved", texts.stoppedUnsaved(name));
    }
    if (name === "unsavable") {
      throw new PlexusError("save-failed", texts.notSaved(name, "it refused the connection"), { pids: [100] });
    }
    if (name.startsWith("probe")) {
      return { name, killed: [100], deleted: true as const };
    }
    return options?.save ? { name, killed: [], saved: true as const } : { name, killed: [100] };
  }

  async delete(name: string, options?: { imageIdentity?: string }) {
    this.calls.push(["delete", name, ...(options === undefined ? [] : [options])]);
    if (name.startsWith("busy")) {
      throw new PlexusError("image-running", `Image ${name} is running.`);
    }
    // A one-letter name is one of the rows when there is such an image; any
    // longer name is taken as there.
    if (name.length === 1 && !this.rows.some((each) => each.name === name)) {
      throw new PlexusError("no-such-image", texts.noSuchImage(name));
    }
    return { name };
  }

  /** Where a call goes without a look, as `Images` knows it from an earlier one: by default, never. */
  known?: { name: string; endpoint: Endpoint; telemetry?: ImageInfo["telemetry"] };

  answering(name?: string) {
    this.calls.push(["answering", name]);
    return this.known !== undefined && (name === undefined || name === this.known.name) ? this.known : undefined;
  }

  /** The error each image logged, by name, with the time it was logged; none by default. */
  readonly logged = new Map<string, LoggedError>();

  callSent(): CallSent {
    return { time: Date.now(), crashFileSize: 0 };
  }

  async imageEnd(name: string, sent: CallSent): Promise<ImageEnd> {
    const logged = this.logged.get(name);
    return logged !== undefined && logged.time >= sent.time ? { error: logged } : {};
  }

  /** The uses recorded, and those ended, by image and session. */
  readonly uses: Array<[string, SessionUse]> = [];
  readonly usesEnded: Array<[string, string]> = [];
  /** The calls recorded, as they start and as they end, by image. */
  readonly callsRecorded: string[] = [];

  used(name: string, use: SessionUse, call?: ImageCall) {
    this.uses.push([name, use]);
    if (call !== undefined) {
      this.callsRecorded.push(`${call.tool} on ${name} starts`);
    }
    const now = new Date().toISOString();
    this.rows = this.rows.map((each) =>
      sameName(each.name, name)
        ? {
            ...each,
            sessions: [
              { ...each.sessions?.find(({ id }) => id === use.id), ...use, firstUsed: now, lastUsed: now, pid: 1 },
              ...(each.sessions ?? []).filter(({ id }) => id !== use.id),
            ],
          }
        : each,
    );
  }

  callEnded(name: string, _id: string, call: ImageCall, end: CallEnd) {
    this.callsRecorded.push(`${call.tool} on ${name} ${end}`);
  }

  useEnded(name: string, id: string) {
    this.usesEnded.push([name, id]);
  }
}

function tool(name: string, properties: Record<string, object> = {}, required: string[] = []): Tool {
  const json = properties as NonNullable<Tool["inputSchema"]["properties"]>;
  return { name, description: `${name} in the image`, inputSchema: { type: "object", properties: json, required } };
}

type Forwarded = { endpoint: Endpoint; name: string; args: Record<string, unknown>; options: ForwardOptions };

/** A stream the server opened to an image: what it named, and whether it closed it. */
type Listened = { url: string; client: unknown; toolsChanged: () => void; closed: boolean };

async function connect(
  images: FakeImages,
  toolsByUrl: Record<string, Tool[] | Error> = {},
  answer: NonNullable<PlexusMcpServerOptions["callTool"]> = async (_endpoint, name) => ({
    content: [{ type: "text", text: `${name} answered` }],
  }),
  extra: Partial<PlexusMcpServerOptions> = {},
  host = "test",
) {
  const forwarded: Forwarded[] = [];
  const listened: Listened[] = [];
  const server = createPlexusMcpServer({
    images,
    imagesIn: () => images,
    listen: (endpoint, toolsChanged, options) => {
      const stream: Listened = { url: endpoint.url, client: options.client, toolsChanged, closed: false };
      listened.push(stream);
      return { closed: new Promise(() => undefined), close: () => (stream.closed = true) };
    },
    listTools: async (endpoint) => {
      const tools = toolsByUrl[endpoint.url];
      if (tools instanceof Error || tools === undefined) {
        throw tools ?? new Error("connection refused");
      }
      return tools;
    },
    ...extra,
    callTool: async (endpoint, name, args, options): Promise<CallToolResult> => {
      forwarded.push({ endpoint, name, args, options });
      return answer(endpoint, name, args, options);
    },
  });
  const client = new Client({ name: host, version: "1.0.0" });
  let listChanged = 0;
  const changes: unknown[] = [];
  client.setNotificationHandler("notifications/tools/list_changed", (notification) => {
    listChanged += 1;
    changes.push(notification.params);
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  // What the server answered, by request id.
  const responded: unknown[] = [];
  const send = serverTransport.send.bind(serverTransport);
  serverTransport.send = async (message, options) => {
    if ("id" in message && ("result" in message || "error" in message)) {
      responded.push(message.id);
    }
    return send(message, options);
  };
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    forwarded,
    listened,
    responded,
    listChanged: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return listChanged;
    },
    /** The params of each tool list change the host was told of. */
    changes,
    call: async (name: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name, arguments: args })) as CallToolResult,
  };
}

/** `plexus mcp` served over streams as over stdio, and a 2026-07-28 host calling its tools there. */
function servedOverStreams(images: FakeImages, connection: Connection = {}, extra: Partial<PlexusMcpServerOptions> = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const answered = new Map<number, (message: { result?: any }) => void>();
  // The notifications sent to the host, by method.
  const told: string[] = [];
  let buffer = "";
  output.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)) as { id?: number; method?: string; result?: unknown };
      buffer = buffer.slice(end + 1);
      if (message.id !== undefined) answered.get(message.id)?.(message);
      else if (message.method !== undefined) told.push(message.method);
    }
  });
  const serving = runPlexusMcpServer(
    {
      images,
      imagesIn: () => images,
      listTools: async () => [],
      listen: () => ({ closed: new Promise(() => undefined), close: () => undefined }),
      ...extra,
    },
    { input, output, ...connection },
  );
  let id = 0;
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const tell = (message: object) => input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  /** Sends a request, whose id is the count of those sent, with `more` in its `_meta`, and answers its response. */
  const ask = (method: string, params: object = {}, more: object = {}) =>
    new Promise<{ result?: any }>((resolve) => {
      id += 1;
      answered.set(id, resolve);
      tell({ id, method, params: { ...params, _meta: { ..._meta, ...more } } });
    });
  const call = (name: string, args: Record<string, unknown>, more?: object): Promise<{ result?: CallToolResult }> =>
    ask("tools/call", { name, arguments: args }, more);
  const listed = async (): Promise<string[]> => (await ask("tools/list")).result.tools.map((each: Tool) => each.name);
  return { serving, ask, tell, call, listed, told, input };
}

/** An error as callTool rejects with: its message, and its kind with what that carries. */
function forwardFailure(message: string, kind: Record<string, unknown>): Error {
  return Object.assign(new Error(message), kind);
}

function textOf(result: CallToolResult): string {
  return (result.content[0] as { text: string }).text;
}

const imageToolNames = ["image_templates", "image_create", "image_start", "image_stop", "image_delete", "image_list"];

describe("plexus mcp", () => {
  it("offers the six image tools and says its list changes", async () => {
    const { client } = await connect(new FakeImages([row("dev")]));

    const { tools } = await client.listTools();
    expect(tools.map((each) => each.name)).toEqual(imageToolNames);
    expect(client.getServerCapabilities()?.tools).toEqual({ listChanged: true });
    expect(client.getInstructions()).toContain("Search these tools for any Pharo, Smalltalk, Tonel or .st work.");
    // Some hosts read no more than this of them.
    const start = client.getInstructions()?.slice(0, 512);
    expect(start).toContain("Write Pharo code in an image, not in .st files");
    expect(start).toContain("when tool_search is among\nthem, it finds the rest.");
    // Codex shows its agent the first line only, cut after 250 characters.
    const [firstLine] = client.getInstructions()!.split("\n");
    expect(firstLine).toContain("Search these tools for any Pharo, Smalltalk, Tonel or .st work.");
    expect(firstLine.length).toBeLessThanOrEqual(250);
    expect(client.getInstructions()).toContain("name the image in every call to its tools");
    expect(client.getInstructions()).toContain("do\nnot call, stop or delete it unless the user says so");
    expect(client.getInstructions()).toContain("session=another one that another live session uses");
    expect(client.getInstructions()).toContain("A checkout takes one\nwriter too");
    expect(tools.find((each) => each.name === "image_start")?.description).toContain("An image already running is left as it is.");
    const imageStop = tools.find((each) => each.name === "image_stop")!;
    expect(imageStop.description).toContain("without saving");
    expect(imageStop.description).toContain("With save: true, it saves itself first");
    expect(imageStop.description).toContain("The image's save tool saves it without stopping it.");
    expect(imageStop.inputSchema.properties).toMatchObject({ save: { type: "boolean" } });
    expect(imageStop.inputSchema.required).toEqual(["image"]);
    const imageCreate = tools.find((each) => each.name === "image_create")!;
    expect(imageCreate.inputSchema.required).toEqual(["image"]);
    expect(imageCreate.inputSchema.properties).toMatchObject({ start: { type: "boolean" } });
    expect(tools.find((each) => each.name === "image_delete")!.inputSchema.properties).toMatchObject({
      stop: { type: "boolean" },
    });
  });

  it("adds the running image's tools, its name optional while it is the only one", async () => {
    const { client } = await connect(new FakeImages([row("dev", { port: 7001 }), row("idle")]), {
      "http://127.0.0.1:7001/": [tool("class_search", { name: { type: "string" } }, ["name"])],
    });

    const { tools } = await client.listTools();
    const classSearch = tools.find((each) => each.name === "class_search")!;
    expect(tools.map((each) => each.name)).toEqual([...imageToolNames, "class_search"]);
    expect(classSearch.inputSchema.properties).toMatchObject({ name: { type: "string" }, image: { type: "string" } });
    expect(classSearch.inputSchema.required).toEqual(["name"]);
  });

  it("requires the image once two run, and lists what either has", async () => {
    const images = new FakeImages([
      row("a", { port: 7001 }),
      row("b", { port: 7002 }),
      row("c", { port: 7003 }),
      row("starting", { running: true }),
    ]);
    const { client } = await connect(images, {
      "http://127.0.0.1:7001/": [tool("eval", { code: { type: "string" } }), tool("image_list")],
      "http://127.0.0.1:7002/": [tool("eval", { source: { type: "string" } }), tool("class_search")],
      "http://127.0.0.1:7003/": new Error("connection reset"),
    });

    const { tools } = await client.listTools();
    // The two define eval differently: image_call says what each takes.
    expect(tools.map((each) => each.name)).toEqual([...imageToolNames, "image_call", "eval", "class_search"]);
    const evaluate = tools.find((each) => each.name === "eval")!;
    expect(Object.keys(evaluate.inputSchema.properties ?? {})).toEqual(["code", "source", "image"]);
    expect(evaluate.inputSchema.required).toEqual(["image"]);
    expect(tools.find((each) => each.name === "image_list")?.description).not.toContain("in the image");
  });

  it("lists an image that refuses or closes the connection once it answers again, as after a save", async () => {
    const failures = [forwardFailure("socket hang up", { kind: "closed" }), forwardFailure("connect ECONNREFUSED", { kind: "refused" })];
    const endpoint = { url: "http://127.0.0.1:7001/", pid: process.pid };
    const { client } = await connect(new FakeImages([row("dev", { port: 7001, fields: { endpoint } })]), {}, undefined, {
      listTools: async () => {
        const failure = failures.shift();
        if (failure !== undefined) {
          throw failure;
        }
        return [tool("class_search")];
      },
    });

    expect((await client.listTools()).tools.map((each) => each.name)).toEqual([...imageToolNames, "class_search"]);
  });

  it("lists the other images without one that goes on refusing the connection, at once when its VM is gone or it answers an error", async () => {
    const refusing = (pid: number) => row("saving", { port: 7001, fields: { endpoint: { url: "http://127.0.0.1:7001/", pid } } });
    const images = new FakeImages([refusing(process.pid), row("dev", { port: 7002 })]);
    const toolsByUrl: Record<string, Tool[] | Error> = {
      "http://127.0.0.1:7001/": forwardFailure("connect ECONNREFUSED", { kind: "refused" }),
      "http://127.0.0.1:7002/": [tool("class_search")],
    };
    const { client } = await connect(images, toolsByUrl);
    const names = [...imageToolNames, "class_search"];

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let listed: string[] | undefined;
      const listing = client.listTools().then(({ tools }) => (listed = tools.map((each) => each.name)));
      await vi.advanceTimersByTimeAsync(1_900);
      expect(listed).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      expect(listed).toEqual(names);
      await listing;

      // No time passes here: a listing that waited would not end.
      images.rows[0] = refusing(2_147_483_646);
      expect((await client.listTools()).tools.map((each) => each.name)).toEqual(names);
      images.rows[0] = refusing(process.pid);
      toolsByUrl["http://127.0.0.1:7001/"] = forwardFailure("MCP error -32603", { kind: "answered", rpcCode: -32603 });
      expect((await client.listTools()).tools.map((each) => each.name)).toEqual(names);
    } finally {
      vi.useRealTimers();
    }
  });

  it("describes the image argument without naming an image, as a host that keeps the schema needs", async () => {
    const images = new FakeImages([row("mine", { port: 7001 })]);
    const listed = [tool("class_search")];
    const { client } = await connect(images, { "http://127.0.0.1:7001/": listed, "http://127.0.0.1:7002/": listed });
    const imageArgument = async () =>
      ((await client.listTools()).tools.find((each) => each.name === "class_search")!.inputSchema.properties as Record<string, unknown>)
        .image;

    const alone = await imageArgument();
    images.rows = [row("mine", { port: 7001 }), row("another-sessions", { port: 7002 })];
    const beside = await imageArgument();

    expect(alone).toEqual({ type: "string", description: "The image to call, as image_list names it." });
    expect(beside).toEqual(alone);
  });

  it("forwards a call to the only running image, without the image argument", async () => {
    const { call, forwarded } = await connect(new FakeImages([row("dev", { port: 7001 })]));

    expect(textOf(await call("class_search", { name: "Object" }))).toBe("class_search answered");
    expect((await call("class_search", { name: "Object", image: "dev" })).isError).toBeUndefined();
    expect(forwarded.map(({ options: _options, ...rest }) => rest)).toEqual([
      { endpoint: { url: "http://127.0.0.1:7001/", pid: 100 }, name: "class_search", args: { name: "Object" } },
      { endpoint: { url: "http://127.0.0.1:7001/", pid: 100 }, name: "class_search", args: { name: "Object" } },
    ]);
  });

  it("names the host to the image in its own place, so that the image answers as it would that host", async () => {
    const asked: unknown[] = [];
    const { client, call, forwarded } = await connect(new FakeImages([row("dev", { port: 7001 })]), {}, undefined, {
      listTools: async (_endpoint, options) => {
        asked.push(options);
        return [tool("class_search")];
      },
    });

    await client.listTools();
    await call("class_search", {});
    expect(asked).toEqual([{ client: { name: "test", version: "1.0.0" } }]);
    expect(forwarded.map(({ options }) => options.client)).toEqual([{ name: "test", version: "1.0.0" }]);
  });

  it("listens to each running image its listing finds, and tells the host once when the image's tools change", async () => {
    const images = new FakeImages([row("a", { port: 7001 }), row("b", { port: 7002 })]);
    const tools = {
      "http://127.0.0.1:7001/": [tool("class_search")],
      "http://127.0.0.1:7002/": [tool("class_search")],
    };
    const { client, listened, listChanged } = await connect(images, tools);

    await client.listTools();
    await client.listTools();
    expect(listened.map(({ url, client: named }) => ({ url, named }))).toEqual([
      { url: "http://127.0.0.1:7001/", named: { name: "test", version: "1.0.0" } },
      { url: "http://127.0.0.1:7002/", named: { name: "test", version: "1.0.0" } },
    ]);

    // The changes coming within a tenth of a second, as a load brings several.
    const change = async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        listened[0].toolsChanged();
        listened[0].toolsChanged();
        listened[1].toolsChanged();
        await vi.advanceTimersByTimeAsync(100);
      } finally {
        vi.useRealTimers();
      }
      return listChanged();
    };
    // They list the same tools still.
    expect(await change()).toBe(0);
    tools["http://127.0.0.1:7001/"].push(tool("loaded"));
    expect(await change()).toBe(1);

    // An image no longer running is no longer listened to.
    images.rows = [row("a", { port: 7001 })];
    await client.listTools();
    expect(listened.map((each) => each.closed)).toEqual([false, true]);
  });

  it("forwards without a look where the images know the image that answers, and looks again after a failed call", async () => {
    const images = new FakeImages([row("dev", { port: 7001 })]);
    images.known = { name: "dev", endpoint: { url: "http://127.0.0.1:7009/", pid: 100 } };
    let fail = false;
    const { call, forwarded } = await connect(images, {}, async (_endpoint, name) => {
      if (fail) {
        throw forwardFailure("connect ECONNREFUSED 127.0.0.1:7009", { kind: "refused" });
      }
      return { content: [{ type: "text", text: `${name} answered` }] };
    });

    await call("class_search", { name: "Object" });
    await call("class_search", { name: "Object", image: "dev" });
    expect(forwarded.map((each) => each.endpoint.url)).toEqual(["http://127.0.0.1:7009/", "http://127.0.0.1:7009/"]);
    expect(images.calls.filter(([method]) => method === "list")).toEqual([]);

    fail = true;
    await call("class_search", { name: "Object" });
    expect(images.calls.filter(([method]) => method === "list")).toEqual([["list", "dev"]]);
  });

  it("answers a start of an image already running as no error, with no error span", async () => {
    const recording = recordSpans();
    try {
      const { call } = await connect(new FakeImages([row("dev", { port: 7001 }), row("other", { port: 7002 })]));
      const answer = await call("image_start", { image: "dev" });

      expect(answer.isError).toBeUndefined();
      expect(textOf(answer)).toBe(
        'Image dev was already running. This session did not start it, so it may be another session\'s. Pass image: "dev" to its tools while another image runs.',
      );
      const spans = recording.exporter.getFinishedSpans();
      expect(spans.filter((span) => span.status.code === SpanStatusCode.ERROR)).toEqual([]);
      expect(servedSpans(recording.exporter)[0].attributes).not.toHaveProperty("plexus.error.code");
    } finally {
      recording.end();
    }
  });

  it("among several images, sends a call naming none to the only one that has the tool, and says when none has it", async () => {
    const recording = recordSpans();
    try {
      const { call, forwarded } = await connect(
        new FakeImages([row("a", { port: 7001 }), row("b", { port: 7002 })]),
        {
          "http://127.0.0.1:7001/": [tool("eval"), tool("image_evaluate")],
          "http://127.0.0.1:7002/": [tool("eval"), tool("class_get")],
        },
      );

      expect(textOf(await call("class_get", { name: "Object" }))).toBe("class_get answered");
      expect(forwarded.map((each) => each.endpoint.url)).toEqual(["http://127.0.0.1:7002/"]);

      const missing = await call("class_search");
      expect(missing.isError).toBe(true);
      expect(textOf(missing)).toBe("No running image (a, b) has a tool class_search: tool_search finds the tools an image has.");
      expect(textOf(await call("evaluate"))).toBe(
        "No running image (a, b) has a tool evaluate, but a lists image_evaluate: call that instead.",
      );
      expect(textOf(await call("eval"))).toBe("Several images are running (a, b): name one with the image argument.");
      expect(forwarded).toHaveLength(1);

      const [, none, , several] = servedSpans(recording.exporter);
      expect(none.attributes).not.toHaveProperty("plexus.error.code");
      expect(none.attributes["error.type"]).toBe("tool_error");
      expect(several.attributes["plexus.error.code"]).toBe("several-images");
    } finally {
      recording.end();
    }
  });

  it("asks which image when an image that may have the tool could not be listed", async () => {
    const { call, forwarded } = await connect(new FakeImages([row("a", { port: 7001 }), row("b", { port: 7002 })]), {
      "http://127.0.0.1:7001/": new Error("busy"),
      "http://127.0.0.1:7002/": [tool("evaluate")],
    });

    expect(textOf(await call("evaluate", { code: "1" }))).toBe(
      "Several images are running (a, b): name one with the image argument.",
    );
    expect(forwarded).toEqual([]);
  });

  it("passes the image's own error as it is", async () => {
    const refused: CallToolResult = { content: [{ type: "text", text: "Unable to compile method." }], isError: true };
    const { call } = await connect(new FakeImages([row("dev", { port: 7001 })]), {}, async () => refused);

    expect(await call("method_compile", { source: "x" })).toEqual(refused);
  });

  it("asks which image when several run, and refuses one that cannot take the call", async () => {
    const { call, forwarded } = await connect(
      new FakeImages([
        row("a", { port: 7001 }),
        row("b", { port: 7002 }),
        row("idle"),
        row("starting", { running: true }),
        row("legacy", { running: true, problem: "not started by this PLexus" }),
      ]),
    );

    const ambiguous = await call("eval");
    expect(ambiguous.isError).toBe(true);
    expect(textOf(ambiguous)).toBe("Several images are running (a, b): name one with the image argument.");

    await call("eval", { image: "b", code: "1" });
    expect(forwarded.at(-1)).toMatchObject({ endpoint: { url: "http://127.0.0.1:7002/" }, args: { code: "1" } });

    const refusals: Array<[string, string]> = [
      ["idle", "Image idle is not running. Start it with image_start; it starts as it was last saved."],
      [
        "starting",
        "Image starting is starting as pid 100: its MCP server does not answer yet. Call it again once image_list shows it running.",
      ],
      [
        "legacy",
        "Image legacy runs as pid 100 but takes no calls: not started by this PLexus. image_stop kills that VM without saving; image_start then starts it as it was last saved.",
      ],
      ["gone", "There is no image gone. image_list names the images there are; image_create makes one."],
    ];
    for (const [image, refusal] of refusals) {
      const result = await call("eval", { image });
      expect(result.isError, image).toBe(true);
      expect(textOf(result), image).toBe(refusal);
    }
    expect(forwarded).toHaveLength(1);
  });

  it("says why no image takes a call that names none", async () => {
    const one = await connect(new FakeImages([row("idle"), row("dev", { running: true })]));
    expect(textOf(await one.call("eval"))).toBe(
      "Image dev is starting as pid 100: its MCP server does not answer yet. Call it again once image_list shows it running.",
    );

    const two = await connect(
      new FakeImages([row("a", { running: true }), row("b", { running: true, problem: "not started by this PLexus" })]),
    );
    const none = await two.call("eval");
    expect(none.isError).toBe(true);
    expect(textOf(none)).toBe("Images a and b are running, but none takes calls: image_list says why.");
    expect(two.forwarded).toEqual([]);
  });

  it("takes the values a model writes in other spellings", async () => {
    const images = new FakeImages([row("dev")]);
    const { call } = await connect(images);

    expect((await call("image_start", { image: ["dev"], display: "Interactive" })).isError).toBeUndefined();
    expect((await call("image_stop", { image: "dev", save: "true" })).isError).toBeUndefined();
    expect(images.calls).toContainEqual(["start", "dev", { display: "interactive" }]);
    expect(images.calls).toContainEqual(["stop", "dev", { save: true }]);
    expect(textOf(await call("image_stop", { image: "dev", save: "maybe" }))).toBe(
      "Invalid arguments for image_stop. save must be boolean, not string.",
    );
  });

  it("names the images there are not once, however many a call names", async () => {
    const { call } = await connect(new FakeImages([row("a")]));
    expect(textOf(await call("image_delete", { image: ["a", "x", "y"] }))).toBe(
      [
        "Deleted image a and its files.",
        "Warning: There are no images x and y. image_list names the images there are; image_create makes one.",
      ].join("\n"),
    );
  });

  it("says which image a call naming none could start, or that there is none", async () => {
    const none = await connect(new FakeImages([]));
    expect(textOf(await none.call("class_search"))).toBe(
      "No image is running to take class_search, and there is none: image_create makes one.",
    );
    const many = await connect(new FakeImages(["a", "b", "c", "d", "e", "f"].map((name) => row(name))));
    expect(textOf(await many.call("class_search"))).toBe(
      "No image is running to take class_search. image_start starts one of the 6 image_list names; image_create makes another.",
    );
  });

  it("knows no tool beyond its own while no image runs", async () => {
    const { call } = await connect(new FakeImages([row("dev")]));
    const result = await call("class_search");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "No image is running to take class_search. image_start starts dev; image_create makes another.",
    );
  });

  describe("to a host that searches its tools", () => {
    const release: ReleaseTools = {
      version: "1.0.0",
      hosts: [{ name: "searches" }],
      tools: [tool("class_search", { name: { type: "string" } }, ["name"]), tool("save")],
    };
    const url = "http://127.0.0.1:7001/";
    const running = [row("dev", { port: 7001 })];
    const names = (tools: Tool[]) => tools.map((each) => each.name);

    it("lists the release's tools with no image, the same while an image of it runs and once it is gone, and tells of no change", async () => {
      const images = new FakeImages([row("dev")]);
      const { client, call, listChanged } = await connect(images, { [url]: release.tools }, undefined, { releaseTools: release }, "searches");
      const before = (await client.listTools()).tools;
      expect(names(before)).toEqual([...imageToolNames, "class_search", "save"]);
      expect(before.at(-2)?.inputSchema).toMatchObject({ properties: { image: { type: "string" } }, required: ["name"] });

      for (const [name, rows] of [
        ["image_start", running],
        ["image_stop", [row("dev")]],
        ["image_start", running],
        ["image_delete", []],
      ] as const) {
        images.rows = [...rows];
        await call(name, { image: "dev" });
        expect(await listChanged(), name).toBe(0);
        expect((await client.listTools()).tools, name).toEqual(before);
      }
    });

    it("lists a tool as the image that runs defines it, and the image's own, until it stops", async () => {
      const own = tool("shop_report");
      const other = tool("save", { path: { type: "string" } }, ["path"]);
      const images = new FakeImages([row("dev")]);
      const { client, call, listChanged } = await connect(images, { [url]: [own, other] }, undefined, { releaseTools: release }, "searches");
      const before = (await client.listTools()).tools;
      images.rows = running;
      await call("image_start", { image: "dev" });
      expect(await listChanged()).toBe(1);
      const during = (await client.listTools()).tools;
      // What the image lacks stays listed: a call to it is the image's to refuse.
      expect(names(during)).toEqual([...imageToolNames, "class_search", "save", "shop_report"]);
      expect(during.find((each) => each.name === "save")?.inputSchema.required).toEqual(["path"]);

      images.rows = [row("dev")];
      await call("image_stop", { image: "dev" });
      expect(await listChanged()).toBe(2);
      expect((await client.listTools()).tools).toEqual(before);
    });

    it("says to start or create an image when a tool listed finds none running", async () => {
      const extra = { releaseTools: release };
      const some = await connect(new FakeImages([row("dev")]), {}, undefined, extra, "searches");
      expect(textOf(await some.call("save"))).toBe(
        "No image is running to take save. image_start starts dev; image_create makes another.",
      );
      const none = await connect(new FakeImages([]), {}, undefined, extra, "searches");
      expect(textOf(await none.call("save"))).toBe("No image is running to take save, and there is none: image_create makes one.");
    });

    it("lists them before it knows the project", async () => {
      const learning = await connectLearning(undefined, release.tools, { releaseTools: release }, "searches");
      expect(names((await learning.client.listTools()).tools)).toEqual([...imageToolNames, "class_search", "save"]);
      expect(textOf(await learning.call("save"))).toBe(texts.noProjectYet());
    });

    it("lists no tool of the release to any other host", async () => {
      const images = new FakeImages(running);
      const { client, call, listChanged } = await connect(images, { [url]: release.tools }, undefined, { releaseTools: release });
      expect(names((await client.listTools()).tools)).toEqual([...imageToolNames, "class_search", "save"]);
      images.rows = [row("dev")];
      await call("image_stop", { image: "dev" });
      expect(await listChanged()).toBe(1);
      expect(names((await client.listTools()).tools)).toEqual(imageToolNames);
    });
  });

  it("tells the host of a start or a stop only when it lists other tools than before", async () => {
    const tools: Record<string, Tool[]> = { "http://127.0.0.1:7001/": [tool("save")] };
    const images = new FakeImages([row("dev", { port: 7001 })]);
    const { client, call, listChanged } = await connect(images, tools);
    await client.listTools();
    // It ran already, and an image that does not run is deleted.
    await call("image_start", { image: "dev" });
    await call("image_delete", { image: "old" });
    expect(await listChanged()).toBe(0);
    images.rows = [row("dev")];
    await call("image_stop", { image: "dev" });
    expect(await listChanged()).toBe(1);
  });

  it("refuses an image argument that is not a name", async () => {
    const { call, forwarded } = await connect(new FakeImages([row("dev", { port: 7001 })]));
    const result = await call("class_search", { image: 3 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Invalid arguments for class_search. image must be string, not integer.");
    expect(forwarded).toEqual([]);
  });

  it("answers the image tools in plain text, refusals as their message", async () => {
    const older = { source: "pin", version: "3.7.0" } as const;
    const images = new FakeImages([
      row("dev", { fields: { template: "Pharo 14.0 - 64bit", pharoVersion: "14.0", mcp: { source: "pin", version: defaultPharoMcpVersion } } }),
      row("old", { port: 7001, fields: { template: "Pharo 13.0 - 64bit", pharoVersion: "13.0", mcp: older } }),
    ]);
    const { call } = await connect(images);
    const olderWarning = `Warning: Image old holds Pharo MCP 3.7.0, and images are created with ${defaultPharoMcpVersion} now, so its tools may differ from the current ones. Recreating it gives it the current MCP.`;

    expect(textOf(await call("image_templates"))).toBe(
      ["1 template in 1 category.", "Official distributions:", "  Pharo 14.0 - 64bit"].join("\n"),
    );
    expect(textOf(await call("image_list"))).toBe(
      [
        "2 images, 1 running.",
        olderWarning,
        "running:",
        "  old pharo=13.0 mcp=3.7.0",
        "stopped:",
        "  dev pharo=14.0",
      ].join("\n"),
    );
    expect(textOf(await call("image_list", { image: "dev" }))).toBe(
      [
        "Image dev is not running.",
        "pharo: 14.0",
        "template: Pharo 14.0 - 64bit",
        `mcp: ${defaultPharoMcpVersion}`,
        "path: /home/.plexus/profiles/images/Scope-dev/Scope-dev.image",
      ].join("\n"),
    );
    expect(
      textOf(
        await call("image_create", { image: "new", template: "Pharo 14.0 - 64bit", category: "Official distributions", start: false }),
      ),
    ).toBe("Created image new; image_start starts it.");
    // A create starts its image unless told not to, and names the template it took when the call named none.
    expect(textOf(await call("image_create", { image: "fresh" }))).toBe(
      'Created image fresh from Pharo 14.0 - 64bit (stable). Started image fresh. Pass image: "fresh" to its tools while another image runs.',
    );
    expect(images.calls.slice(-3)).toEqual([["create", "fresh", {}], ["list", undefined], ["start", "fresh", {}]]);
    expect(textOf(await call("image_start", { image: "dev", display: "interactive" }))).toBe(
      'Started image dev, with its window open. Pass image: "dev" to its tools while another image runs.',
    );
    // Old runs already, and is the only image running, so its start says nothing of image.
    expect(textOf(await call("image_start", { image: "old" }))).toBe(
      ["Image old was already running. This session did not start it, so it may be another session's.", olderWarning].join("\n"),
    );
    expect(textOf(await call("image_stop", { image: "dev" }))).toBe("Stopped image dev; what it had not saved is lost.");
    expect(textOf(await call("image_stop", { image: "old", save: true }))).toBe("Saved and stopped image old.");
    expect(textOf(await call("image_delete", { image: "dev" }))).toBe("Deleted image dev and its files.");
    expect(images.calls).toContainEqual(["create", "new", { template: "Pharo 14.0 - 64bit", category: "Official distributions" }]);
    expect(images.calls).toContainEqual(["start", "dev", { display: "interactive" }]);
    expect(images.calls).toContainEqual(["start", "old", {}]);
    expect(images.calls).toContainEqual(["stop", "dev", {}]);
    expect(images.calls).toContainEqual(["stop", "old", { save: true }]);

    for (const [tool, args, refusal] of [
      ["image_list", { image: "gone" }, "There is no image gone. image_list names the images there are; image_create makes one."],
      ["image_start", { image: "broken" }, "Image broken exited during start."],
      ["image_create", { image: "broken" }, "Created image broken, but it did not start (image_start tries again): Image broken exited during start."],
    ] as const) {
      const refused = await call(tool, args);
      expect(refused.isError, tool).toBe(true);
      expect(textOf(refused), tool).toBe(refusal);
    }
  });

  it("stops or deletes several images in turn, saying why any was not, and refuses only when none was", async () => {
    const images = new FakeImages([row("a"), row("b")]);
    const { call } = await connect(images);

    expect(textOf(await call("image_stop", { image: ["a", "b"], save: true }))).toBe(
      "Saved and stopped image a. Saved and stopped image b.",
    );
    const some = await call("image_delete", { image: ["a", "busy", "b"] });
    expect(some.isError).toBeUndefined();
    expect(textOf(some)).toBe(
      [
        "Deleted image a and its files. Deleted image b and its files.",
        "Warning: Image busy is running, maybe for another session. Once its work is done, image_delete with stop: true stops it without saving, then deletes it.",
      ].join("\n"),
    );
    expect(images.calls.filter(([method]) => method === "delete")).toEqual([
      ["delete", "a"],
      ["delete", "busy"],
      ["delete", "b"],
    ]);
    const none = await call("image_delete", { image: ["busy", "busy-too"] });
    expect(none.isError).toBe(true);
    expect(textOf(none)).toBe(
      [
        "Image busy is running, maybe for another session. Once its work is done, image_delete with stop: true stops it without saving, then deletes it.",
        "Image busy-too is running, maybe for another session. Once its work is done, image_delete with stop: true stops it without saving, then deletes it.",
      ].join("\n"),
    );
  });

  it("stops a running image before deleting it when asked to", async () => {
    const images = new FakeImages([row("dev", { port: 7001 }), row("idle")]);
    const { call } = await connect(images);

    expect(textOf(await call("image_delete", { image: ["dev", "idle"], stop: true }))).toBe(
      "Stopped image dev without saving, and deleted it and its files. Stopped image idle without saving, and deleted it and its files.",
    );
    expect(images.calls.filter(([method]) => method === "stop" || method === "delete")).toEqual([
      ["stop", "dev", { delete: true }],
      ["stop", "idle", { delete: true }],
    ]);
  });

  it("lists every scope's images on request, each of another scope with its scope, warning only of this scope's", async () => {
    const older = { source: "pin", version: "3.7.0" } as const;
    const every = new FakeImages([
      row("Pharo4Agents-dev", { port: 7001, fields: { pharoVersion: "14.0" } }),
      row("Shop-api", { running: true, problem: "it wrote no endpoint" }),
      row("pharo4agents-old", { fields: { mcp: older } }),
      row("scratch_x-dev", { fields: { pharoVersion: "14.0", mcp: older, lastUsed: "2026-11-20T10:00:00Z", imageBytes: 81_000_000 } }),
      row("unscoped"),
    ]);
    const opened: Array<string | undefined> = [];
    const { call } = await connect(new FakeImages([]), {}, undefined, {
      scope: "Pharo4Agents",
      imagesIn: (scope) => {
        opened.push(scope);
        return every;
      },
    });

    expect(textOf(await call("image_list", { all: true }))).toBe(
      [
        "4 images in 3 scopes, 2 running; those of other scopes say their scope.",
        `Warning: Image old holds Pharo MCP 3.7.0, and images are created with ${defaultPharoMcpVersion} now, so its tools may differ from the current ones. Recreating it gives it the current MCP.`,
        "running:",
        "  dev pharo=14.0",
        "unreachable:",
        "  api scope=Shop",
        "stopped:",
        "  old mcp=3.7.0",
        "  dev scope=scratch_x pharo=14.0 mcp=3.7.0 used=2026-11-20 size=81MB",
      ].join("\n"),
    );
    expect(textOf(await call("image_list", { all: true, image: "DEV" }))).toBe(
      [
        "2 images in 2 scopes, 1 running; those of other scopes say their scope.",
        "running:",
        "  dev pharo=14.0",
        "stopped:",
        "  dev scope=scratch_x pharo=14.0 mcp=3.7.0 used=2026-11-20 size=81MB",
      ].join("\n"),
    );
    expect(textOf(await call("image_list", { all: true, image: "gone" }))).toBe("No scope has an image gone.");
    expect(textOf(await call("image_list"))).toBe(texts.noImages());
    expect(opened).toEqual([undefined, undefined, undefined]);
  });

  it("lists the images of the scope this one replaced as this scope's, but for those an image of this scope hides", async () => {
    const every = new FakeImages([
      row("web.55555555-dev", { port: 7001 }),
      row("web-dev"),
      row("Web-old"),
      row("shop.11111111-a"),
    ]);
    const { call } = await connect(new FakeImages([]), {}, undefined, {
      scope: "web.55555555",
      earlierScope: "web",
      imagesIn: () => every,
    });

    expect(textOf(await call("image_list", { all: true }))).toBe(
      [
        "4 images in 3 scopes, 1 running; those of other scopes say their scope.",
        "running:",
        "  dev",
        "stopped:",
        "  dev scope=web",
        "  old",
        "  a scope=shop.11111111",
      ].join("\n"),
    );
  });

  it("deletes an image of another scope, refusing one that runs there, stop or not", async () => {
    const other = new FakeImages([row("a")]);
    const store = new FakeImages([row("scratch_x-a"), row("Pharo4Agents-dev")]);
    const opened: Array<string | undefined> = [];
    const { call, listChanged } = await connect(new FakeImages([row("dev", { port: 7001 })]), {}, undefined, {
      scope: "Pharo4Agents",
      imagesIn: (scope, earlier) => {
        if (scope === undefined) {
          return store;
        }
        opened.push(earlier === undefined ? scope : `${scope} after ${earlier}`);
        return other;
      },
    });

    expect(textOf(await call("image_delete", { image: "probe", scope: "scratch_x" }))).toBe(
      "Deleted image probe of scope scratch_x and its files.",
    );
    // A project directory's path is the scope it gives, and the one it gave before.
    const pathScope = scopeOfProject("/Users/ada/scratch-x");
    expect(textOf(await call("image_delete", { image: ["probe", "a"], scope: "/Users/ada/scratch-x" }))).toBe(
      `Deleted image probe of scope ${pathScope} and its files. Deleted image a of scope ${pathScope} and its files.`,
    );
    const running = await call("image_delete", { image: "busy", scope: "scratch_x", stop: true });
    expect(running.isError).toBe(true);
    expect(textOf(running)).toBe(
      "Image busy of scope scratch_x is running, likely for a session of that project, and is not stopped from another one. Once it is stopped, image_delete deletes it.",
    );
    const missing = await call("image_delete", { image: ["x", "y"], scope: "scratch_x" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toBe(
      "There are no images x and y in scope scratch_x. image_list with all: true names every scope's images.",
    );
    expect(textOf(await call("image_delete", { image: "x", scope: "scratch_x" }))).toBe(
      "There is no image x in scope scratch_x. image_list with all: true names every scope's images.",
    );
    expect(other.calls.filter(([method]) => method === "stop")).toEqual([]);
    expect(opened).toEqual(["scratch_x", `${pathScope} after scratch_x`, "scratch_x", "scratch_x", "scratch_x"]);
    expect(await listChanged()).toBe(0);

    // This scope, in any case, is no other scope.
    expect(textOf(await call("image_delete", { image: "dev", scope: "pharo4agents", stop: true }))).toBe(
      "Stopped image dev without saving, and deleted it and its files.",
    );
    expect(textOf(await call("image_delete", { image: "dev", scope: " Pharo4Agents " }))).toBe("Deleted image dev and its files.");
    expect(opened).toHaveLength(5);
    expect(await listChanged()).toBe(2);
  });

  it("reads a bare project name as the one scope of that name, and refuses one that names several", async () => {
    const other = new FakeImages([row("a")]);
    const store = new FakeImages([
      row("shop.11111111-a"),
      row("shop.22222222-b"),
      row("api.33333333-c"),
      row("Api-d"),
      row("solo.44444444-e"),
      row("web-dev"),
    ]);
    const opened: string[] = [];
    const { call } = await connect(new FakeImages([row("dev", { port: 7001 })]), {}, undefined, {
      scope: "web.55555555",
      earlierScope: "web",
      imagesIn: (scope) => {
        if (scope === undefined) {
          return store;
        }
        opened.push(scope);
        return other;
      },
    });

    const several = await call("image_delete", { image: "a", scope: "shop" });
    expect(several.isError).toBe(true);
    expect(textOf(several)).toBe(texts.severalScopesNamed("shop", ["shop.11111111", "shop.22222222"]));
    // The scope a project had before, and the one it has now, are two scopes of that name.
    expect(textOf(await call("image_delete", { image: "a", scope: "API" }))).toBe(
      texts.severalScopesNamed("API", ["Api", "api.33333333"]),
    );
    expect(textOf(await call("image_delete", { image: "a", scope: "solo" }))).toBe(
      "Deleted image a of scope solo.44444444 and its files.",
    );
    expect(textOf(await call("image_delete", { image: "a", scope: "shop.22222222" }))).toBe(
      "Deleted image a of scope shop.22222222 and its files.",
    );
    // This project's earlier scope is this project's.
    expect(textOf(await call("image_delete", { image: "dev", scope: "web" }))).toBe("Deleted image dev and its files.");
    expect(opened).toEqual(["solo.44444444", "shop.22222222"]);
  });

  it("attaches the checkout holding the project to an image created for it, and says what the image answered", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "plexus-project-"));
    const checkout = path.join(temporary, "hello-world");
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    fs.mkdirSync(path.join(checkout, "pharo"));
    const attached: NonNullable<PlexusMcpServerOptions["callTool"]> = async (_endpoint, _name, args) => ({
      content: [
        {
          type: "text",
          text: [
            `Attached repository ${String(args.repository)} at ${String(args.location)}, on branch main, with its sources in src.`,
            `Warning: Repository ${String(args.repository)} has no packages; repository_update addPackages adds them.`,
          ].join("\n"),
        },
      ],
    });
    const images = new FakeImages();
    const { call, forwarded } = await connect(images, {}, attached, { project: path.join(checkout, "pharo") });

    expect(textOf(await call("image_create", { image: "dev" }))).toBe(
      [
        `Created image dev from Pharo 14.0 - 64bit (stable). Started image dev. Attached repository hello-world at ${checkout}, on branch main, with its sources in src.`,
        "Warning: Repository hello-world has no packages; repository_update addPackages adds them.",
      ].join("\n"),
    );
    expect(forwarded).toEqual([
      { endpoint: { url: "http://127.0.0.1:7001/" }, name: "repository_attach", args: { repository: "hello-world", location: checkout }, options: { client: { name: "test", version: "1.0.0" } } },
    ]);
    // A disposable image is attached too; an image left stopped is not.
    await call("image_create", { image: "probe", disposable: true });
    await call("image_create", { image: "idle", start: false });
    expect(forwarded).toHaveLength(2);
    // A copy is given the checkout, whose repositories its image has it forgets, so that the attach takes their place.
    await call("image_create", { image: "copy", from: "/images/Work" });
    await call("image_create", { image: "copy-idle", from: "/images/Work", start: false });
    const creates = images.calls.filter(([method]) => method === "create").map(([, name, options]) => [name, (options as CreateOptions).attaches]);
    expect(creates).toEqual([
      ["dev", undefined],
      ["probe", undefined],
      ["idle", undefined],
      ["copy", checkout],
      ["copy-idle", undefined],
    ]);

    // An MCP before 4.0.0, which says no version and a copy may keep, takes the repository's name as name.
    class KeptMcp extends FakeImages {
      constructor(readonly version?: string) {
        super();
      }
      override async create(name: string, options: CreateOptions) {
        const mcp = { source: "image" as const, ...(this.version === undefined ? {} : { version: this.version }) };
        return { ...(await super.create(name, options)), mcp };
      }
    }
    const older = await connect(new KeptMcp(), {}, attached, { project: checkout });
    await older.call("image_create", { image: "kept", from: "/images/Work" });
    const newer = await connect(new KeptMcp("4.3.0"), {}, attached, { project: checkout });
    await newer.call("image_create", { image: "kept", from: "/images/Work" });
    expect([...older.forwarded, ...newer.forwarded].map(({ args }) => args)).toEqual([
      { name: "hello-world", location: checkout },
      { repository: "hello-world", location: checkout },
    ]);

    fs.rmSync(temporary, { recursive: true, force: true });
  });

  it("attaches a linked worktree under its repository's name, and under its directory's when the image has a repository of that name", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "plexus-project-"));
    const git = path.join(temporary, "hello-world", ".git", "worktrees", "a-task");
    const worktree = path.join(temporary, "a-task");
    fs.mkdirSync(git, { recursive: true });
    fs.writeFileSync(path.join(git, "commondir"), "../..\n");
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${git}\n`);
    const answering = (refuses: Record<string, string>): NonNullable<PlexusMcpServerOptions["callTool"]> => async (_endpoint, _name, args) => {
      const refusal = refuses[String(args.repository)];
      return refusal === undefined
        ? { content: [{ type: "text", text: `Attached repository ${String(args.repository)} at ${String(args.location)}, on branch task.\nWarning: It has no packages.` }] }
        : { content: [{ type: "text", text: `${refusal}\nMore on it.` }], isError: true };
    };
    const start = "Created image dev from Pharo 14.0 - 64bit (stable). Started image dev.";

    const own = await connect(new FakeImages(), {}, answering({}), { project: worktree });
    expect(textOf(await own.call("image_create", { image: "dev" }))).toBe(
      `${start} Attached repository hello-world at ${worktree}, on branch task.\nWarning: It has no packages.`,
    );
    expect(own.forwarded.map(({ args }) => args)).toEqual([{ repository: "hello-world", location: worktree }]);

    const taken = await connect(new FakeImages(), {}, answering({ "hello-world": "That name is registered." }), { project: worktree });
    expect(textOf(await taken.call("image_create", { image: "dev" }))).toBe(
      [
        `${start} Attached repository a-task at ${worktree}, on branch task.`,
        "Warning: The checkout is attached under its directory's name, as the image did not take hello-world: That name is registered.",
        "Warning: It has no packages.",
      ].join("\n"),
    );

    const failed = `${start} It did not attach this project's checkout, ${worktree}: see the end of this answer.`;
    const ofRepository = "repository_attach as hello-world:\n  That name is registered.\n  More on it.";
    const neither = await connect(new FakeImages(), {}, answering({ "hello-world": "That name is registered.", "a-task": "Run:\ngit diff" }), { project: worktree });
    expect(textOf(await neither.call("image_create", { image: "dev" }))).toBe(
      [failed, ofRepository, "repository_attach as a-task:\n  Run:\n  git diff\n  More on it."].join("\n"),
    );
    expect(neither.forwarded).toHaveLength(2);

    // What follows both refusals is said once when it is the same.
    const same = await connect(new FakeImages(), {}, answering({ "hello-world": "No hello-world.", "a-task": "No a-task." }), { project: worktree });
    expect(textOf(await same.call("image_create", { image: "dev" }))).toBe(
      [failed, "repository_attach as hello-world, then as a-task:\n  No hello-world.\n  No a-task.\n  More on it."].join("\n"),
    );

    // A retry that gets no answer keeps what the image said first.
    const first = answering({ "hello-world": "That name is registered." });
    const silent = await connect(new FakeImages(), {}, async (endpoint, name, args, options) => {
      if (args.repository === "a-task") {
        throw new Error("The image does not answer.");
      }
      return first(endpoint, name, args, options);
    }, { project: worktree });
    expect(textOf(await silent.call("image_create", { image: "dev" }))).toBe(
      [failed, ofRepository, "repository_attach as a-task:\n  The image does not answer."].join("\n"),
    );
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  it("says when the image was made with another commit of the project than the checkout's, but not for a copy", async () => {
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "plexus-project-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd: checkout, encoding: "utf8" }).trim();
    const commit = (text: string) => {
      fs.mkdirSync(path.join(checkout, "Core"), { recursive: true });
      fs.writeFileSync(path.join(checkout, "Core", "package.st"), text);
      git("add", "-A");
      git("commit", "-q", "-m", "work");
      return git("rev-parse", "HEAD");
    };
    git("init", "-q");
    const older = commit("older");
    const head = commit("newer");
    class MadeWith extends FakeImages {
      constructor(readonly made: string) {
        super();
      }
      commits = () => [this.made];
    }
    const attached: NonNullable<PlexusMcpServerOptions["callTool"]> = async () => ({ content: [{ type: "text", text: "Attached." }] });
    const created = async (made: string, args: Record<string, unknown> = {}) => {
      const { call } = await connect(new MadeWith(made), {}, attached, { project: checkout });
      return textOf(await call("image_create", { image: "dev", ...args }));
    };

    expect(await created(older)).toContain(
      `Attached.\nWarning: The project's code in the image is older than the checkout: made with commit ${older.slice(0, 8)}, it lacks 1 commit of the checkout.`,
    );
    expect(await created(head)).not.toContain("Warning");
    expect(await created(older, { from: "/images/Work" })).not.toContain("Warning");
    await fs.promises.rm(checkout, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("makes the image all the same when it does not attach the project's checkout, and says why", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "plexus-project-"));
    const checkout = path.join(temporary, "MCP");
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    const refused = await connect(
      new FakeImages(),
      {},
      async () => ({ content: [{ type: "text", text: "MCP already registered.\nrepository_search lists it." }], isError: true }),
      { project: checkout },
    );
    const answer = await refused.call("image_create", { image: "dev" });
    expect(answer.isError).not.toBe(true);
    expect(textOf(answer)).toBe(
      [
        `Created image dev from Pharo 14.0 - 64bit (stable). Started image dev. It did not attach this project's checkout, ${checkout}: see the end of this answer.`,
        "repository_attach as MCP:",
        "  MCP already registered.",
        "  repository_search lists it.",
      ].join("\n"),
    );
    const unreachable = await connect(
      new FakeImages(),
      {},
      async () => {
        throw new Error("Image at http://127.0.0.1:7001/ did not answer.");
      },
      { project: checkout },
    );
    expect(textOf(await unreachable.call("image_create", { image: "dev" }))).toBe(
      `Created image dev from Pharo 14.0 - 64bit (stable). Started image dev. It did not attach this project's checkout, ${checkout}: Image at http://127.0.0.1:7001/ did not answer.`,
    );

    // Outside any checkout, or with no project, nothing is asked of the image.
    const outside = await connect(new FakeImages(), {}, undefined, { project: temporary });
    expect(textOf(await outside.call("image_create", { image: "dev" }))).toBe("Created image dev from Pharo 14.0 - 64bit (stable). Started image dev.");
    const none = await connect(new FakeImages());
    await none.call("image_create", { image: "dev" });
    expect([...outside.forwarded, ...none.forwarded]).toEqual([]);
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  it("makes a disposable image on request, says so, and deletes it at its stop", async () => {
    const images = new FakeImages([row("dev", { fields: { pharoVersion: "14.0" } })]);
    const { client, call } = await connect(images);
    const { tools } = await client.listTools();

    expect(client.getInstructions()).toContain("is created with disposable: true:\na stop deletes it, so stop it as soon as the check is done.");
    expect(tools.find((each) => each.name === "image_create")!.inputSchema.properties).toMatchObject({
      disposable: { type: "boolean" },
      fresh: { type: "boolean" },
    });
    expect(tools.find((each) => each.name === "image_stop")!.description).toContain("A disposable image is deleted instead, and takes no save.");
    expect(textOf(await call("image_create", { image: "probe", template: "12", disposable: true, start: false }))).toBe(
      "Created disposable image probe; image_start starts it.",
    );
    expect(images.calls).toContainEqual(["create", "probe", { template: "12", disposable: true }]);
    await call("image_create", { image: "nightly", template: "development", fresh: true, start: false });
    expect(images.calls).toContainEqual(["create", "nightly", { template: "development", fresh: true }]);
    images.rows = [
      row("probe", { port: 7001, fields: { pharoVersion: "12.0", disposable: true } }),
      row("probe-idle", { fields: { pharoVersion: "12.0", disposable: true } }),
    ];
    expect(textOf(await call("image_list"))).toBe(
      ["2 images, 1 running.", "running:", "  probe pharo=12.0 disposable=true", "stopped:", "  probe-idle pharo=12.0 disposable=true"].join("\n"),
    );
    expect(textOf(await call("image_list", { image: "probe" }))).toContain("\ndisposable: true\n");
    expect(textOf(await call("image_stop", { image: "probe" }))).toBe("Stopped and deleted disposable image probe.");
    // Its stop deleted it: the delete asks nothing more.
    expect(textOf(await call("image_delete", { image: "probe-idle", stop: true }))).toBe(
      "Stopped image probe-idle without saving, and deleted it and its files.",
    );
    expect(images.calls.filter(([method]) => method === "delete")).toEqual([]);
  });

  it("opens an image's window when the server's default says so, unless the call says otherwise", async () => {
    const images = new FakeImages([row("old", { port: 7001 })]);
    const { client, call } = await connect(images, {}, undefined, { display: "interactive" });
    const { tools } = await client.listTools();
    for (const name of ["image_create", "image_start"]) {
      expect(tools.find((each) => each.name === name)!.inputSchema.properties?.display).toMatchObject({
        enum: ["headless", "interactive"],
        description: "interactive, its window open, unless headless is asked for.",
      });
    }
    await call("image_create", { image: "new" });
    await call("image_create", { image: "quiet", display: "headless" });
    await call("image_create", { image: "idle", start: false });
    await call("image_start", { image: "dev" });
    expect(images.calls.filter(([method]) => method === "start")).toEqual([
      ["start", "new", { display: "interactive" }],
      ["start", "quiet", { display: "headless" }],
      ["start", "dev", { display: "interactive" }],
    ]);
    // A create starts the image it made, and no other of that name.
    expect(images.startedOnly).toEqual(["made new", "made quiet", undefined]);
    // An image already running headless stays so: only a restart opens its window.
    expect(textOf(await call("image_start", { image: "old" }))).toBe(
      "Image old was already running. This session did not start it, so it may be another session's. It runs without its window, which only a restart opens: image_stop with save: true, then image_start with display: interactive.",
    );
  });

  it("starts headless by default, and says how to open the window of an image running without it", async () => {
    const images = new FakeImages([row("old", { port: 7001 })]);
    const { client, call } = await connect(images);
    const { tools } = await client.listTools();
    expect(tools.find((each) => each.name === "image_create")!.inputSchema.properties?.display).toMatchObject({
      description: "headless unless interactive is asked for: interactive opens the image's window.",
    });
    await call("image_create", { image: "seen", display: "interactive" });
    expect(images.calls).toContainEqual(["start", "seen", { display: "interactive" }]);
    expect(textOf(await call("image_start", { image: "old" }))).toBe(
      "Image old was already running. This session did not start it, so it may be another session's.",
    );
    expect(textOf(await call("image_start", { image: "old", display: "interactive" }))).toBe(
      "Image old was already running. This session did not start it, so it may be another session's. It runs without its window, which only a restart opens: image_stop with save: true, then image_start with display: interactive.",
    );
  });

  const stops = (images: FakeImages) => images.calls.filter(([method]) => method === "stop").map(([, name]) => name);

  it("stops, as the host closes it, the disposable images whose VM it launched, and no other", async () => {
    const images = new FakeImages([row("dev", { port: 7001, fields: { disposable: true } }), row("kept")]);
    const { serving, call, input } = servedOverStreams(images);
    await call("image_create", { image: "probe", disposable: true });
    await call("image_start", { image: "dev" });
    await call("image_start", { image: "kept" });

    input.end();
    await serving;
    expect(images.ended).toEqual(["probe asked to stop"]);
    expect(images.calls.filter(([method]) => method === "stop")).toEqual([
      ["stop", "probe", { launched: expect.objectContaining({ pid: 100 }), kill: { killGraceMs: expect.any(Number), groupGraceMs: expect.any(Number) } }],
    ]);
  });

  it("stops what it launched for each session, whose images may share a name", async () => {
    const of = new Map<string | undefined, FakeImages>();
    const imagesIn = (scope: string | undefined) => {
      if (!of.has(scope)) of.set(scope, new FakeImages());
      return of.get(scope)!;
    };
    const { serving, call, input } = servedOverStreams(new FakeImages(), {}, { images: undefined, imagesIn });
    const directories = ["one", "two"].map((name) => fs.mkdtempSync(path.join(os.tmpdir(), `plexus-${name}-`)));
    try {
      for (const [index, project] of directories.entries()) {
        await call("image_create", { image: "probe", disposable: true, project }, { threadId: `chat-${index}` });
      }
      const served = [...of.values()].filter((each) => each.calls.some(([method]) => method === "start"));
      expect(served).toHaveLength(2);

      input.end();
      await serving;
      expect(served.map((each) => each.ended)).toEqual([["probe asked to stop"], ["probe asked to stop"]]);
    } finally {
      directories.forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }));
    }
  });

  it("returns, once asked to close, within its wait however long a stop takes, having killed what still runs outright", async () => {
    const images = new FakeImages();
    images.stop = () => new Promise(() => undefined);
    const closing = new AbortController();
    const { serving, call } = servedOverStreams(images, { closing: closing.signal, closeWaitMs: 100 });
    await call("image_create", { image: "probe", disposable: true });

    closing.abort();
    await serving;
    expect(images.ended).toEqual(["probe killed outright"]);
  });

  it("keeps the close's wait from the signal that comes once its input closed", async () => {
    const images = new FakeImages();
    let stopping = false;
    images.stop = () => {
      stopping = true;
      return new Promise(() => undefined);
    };
    const closing = new AbortController();
    const { serving, call, input } = servedOverStreams(images, { closing: closing.signal, closeWaitMs: 100 });
    await call("image_create", { image: "probe", disposable: true });

    input.end();
    await vi.waitFor(() => expect(stopping).toBe(true));
    closing.abort();
    await serving;
    expect(images.ended).toEqual(["probe killed outright"]);
  });

  it("closes in time though the host reads nothing any more, and no list of images comes", async () => {
    const images = new FakeImages();
    const closing = new AbortController();
    let reads = true;
    const output = new Writable({ highWaterMark: 1, write: (_chunk, _encoding, taken) => void (reads && taken()) });
    const input = new PassThrough();
    const serving = runPlexusMcpServer(
      { images, imagesIn: () => images, listTools: async () => [], listen: () => ({ closed: new Promise(() => undefined), close: () => undefined }) },
      { input, output, closing: closing.signal, closeWaitMs: 300 },
    );
    const _meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const ask = (id: number, method: string, params: object) => input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta } })}\n`);
    ask(1, "subscriptions/listen", { notifications: { toolsListChanged: true } });
    ask(2, "tools/call", { name: "image_create", arguments: { image: "probe", disposable: true } });
    await vi.waitFor(() => expect(images.calls.some(([method]) => method === "start")).toBe(true));
    reads = false;
    images.list = () => new Promise(() => undefined);

    closing.abort();
    await serving;
    expect(images.ended).toEqual(["probe asked to stop"]);
    expect(stops(images)).toEqual(["probe"]);
  });

  it("ends a disposable image whose start has not answered as it closes, and deletes it once the start let go", async () => {
    const images = new FakeImages([row("probe", { fields: { disposable: true } })]);
    images.holdsStarts = true;
    const closing = new AbortController();
    const { serving, call } = servedOverStreams(images, { closing: closing.signal });
    void call("image_start", { image: "probe" });
    await vi.waitFor(() => expect(images.calls.some(([method]) => method === "start")).toBe(true));
    await new Promise((resolve) => setImmediate(resolve));

    closing.abort();
    await serving;
    expect(images.ended).toEqual(["probe asked to stop"]);
    expect(stops(images)).toEqual(["probe"]);
  });

  it("waits for no start of an image to keep, and leaves its VM", async () => {
    const images = new FakeImages([row("kept")]);
    images.holdsStarts = true;
    const { serving, call, input } = servedOverStreams(images);
    void call("image_start", { image: "kept" });
    await vi.waitFor(() => expect(images.calls.some(([method]) => method === "start")).toBe(true));
    await new Promise((resolve) => setImmediate(resolve));

    input.end();
    await serving;
    expect(images.ended).toEqual([]);
    expect(stops(images)).toEqual([]);
  });

  it("kills at once a VM launched once it closed, which no one is left to use, and deletes its image if disposable", async () => {
    for (const disposable of [true, false]) {
      const images = new FakeImages([row("late", { fields: disposable ? { disposable } : {} })]);
      let launch: () => void = () => undefined;
      images.beforeLaunch = new Promise((resolve) => (launch = resolve));
      const closing = new AbortController();
      const { serving, call } = servedOverStreams(images, { closing: closing.signal });
      void call("image_start", { image: "late" });
      await vi.waitFor(() => expect(images.calls.some(([method]) => method === "start")).toBe(true));

      closing.abort();
      launch();
      await serving;
      expect(images.ended).toEqual(["late killed outright"]);
      expect(stops(images)).toEqual(disposable ? ["late"] : []);
    }
  });

  it("deletes a disposable image whose create ends as it closes, and starts none", async () => {
    const images = new FakeImages();
    let created: () => void = () => undefined;
    const create = images.create.bind(images);
    images.create = async (name, options) => {
      const made = await create(name, options);
      await new Promise<void>((resolve) => (created = resolve));
      return made;
    };
    const closing = new AbortController();
    const { serving, call } = servedOverStreams(images, { closing: closing.signal });
    void call("image_create", { image: "probe", disposable: true });
    await vi.waitFor(() => expect(images.calls.some(([method]) => method === "create")).toBe(true));
    await new Promise((resolve) => setImmediate(resolve));

    closing.abort();
    created();
    await serving;
    expect(images.calls.some(([method]) => method === "start")).toBe(false);
    // Another server may have made one of its own under the name since.
    expect(images.calls).toContainEqual(["delete", "probe", { imageIdentity: "made probe" }]);
  });

  it("waits, as it closes, for the stop of a disposable image under way", async () => {
    const images = new FakeImages();
    let stopped: () => void = () => undefined;
    const stop = images.stop.bind(images);
    images.stop = async (name, options) => {
      if (options?.launched === undefined) {
        images.calls.push(["asked to quit", name]);
        await new Promise<void>((resolve) => (stopped = resolve));
      }
      return stop(name, options);
    };
    const { serving, call, input } = servedOverStreams(images);
    await call("image_create", { image: "probe", disposable: true });
    void call("image_stop", { image: "probe" });
    await vi.waitFor(() => expect(images.calls.some(([method]) => method === "asked to quit")).toBe(true));

    let closed = false;
    void serving.then(() => (closed = true));
    input.end();
    // Its VM is ended whatever the stop waits for.
    await vi.waitFor(() => expect(images.ended).toEqual(["probe asked to stop"]));
    expect(closed).toBe(false);
    stopped();
    await serving;
  });

  it("refuses arguments that break a tool's schema before any of it runs", async () => {
    const images = new FakeImages([row("dev")]);
    const { call } = await connect(images);

    for (const [tool, args, refusal] of [
      ["image_start", {}, "Invalid arguments for image_start. image is required."],
      ["image_start", { image: "  " }, "Invalid arguments for image_start. image is required."],
      [
        "image_start",
        { name: "dev" },
        "Invalid arguments for image_start. image is required. name is not accepted here; expected one of display, image.",
      ],
      [
        "image_delete",
        { image: "dev", force: true },
        "Invalid arguments for image_delete. force is not accepted here; expected one of image, scope, stop.",
      ],
      [
        "image_start",
        { image: "dev", display: "window" },
        'Invalid arguments for image_start. display must be "headless" or "interactive", not "window".',
      ],
      ["image_create", { image: "new", template: 3 }, "Invalid arguments for image_create. template must be string, not integer."],
      ["image_stop", { image: "dev", save: "yes" }, "Invalid arguments for image_stop. save must be boolean, not string."],
    ] as const) {
      const result = await call(tool, args);
      expect(result.isError, tool).toBe(true);
      expect(textOf(result), JSON.stringify(args)).toBe(refusal);
    }
    expect(images.calls).toEqual([]);
  });

  it("forwards a call in the trace context its _meta carries", async () => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    try {
      const parents: unknown[] = [];
      const { client } = await connect(new FakeImages([row("dev", { port: 7001 })]), {}, async () => {
        // Without an SDK the server's span records nothing and passes the
        // parent it was given on, or an invalid context for none.
        const parent = trace.getSpanContext(context.active());
        parents.push(parent !== undefined && trace.isSpanContextValid(parent) ? parent : undefined);
        return { content: [] };
      });

      await client.callTool({
        name: "class_get",
        arguments: {},
        _meta: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
      });
      await client.callTool({ name: "class_get", arguments: {} });

      expect(parents).toEqual([
        expect.objectContaining({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7", isRemote: true }),
        undefined,
      ]);
    } finally {
      propagation.disable();
      context.disable();
    }
  });

  it("records each call it serves as a SERVER span: its id, the tool, argument names, session and host, no value unless content is on", async () => {
    const exporter = new InMemorySpanExporter();
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }));
    try {
      const { client } = await connect(
        new FakeImages([row("dev", { port: 7001 })]),
        { "http://127.0.0.1:7001/": [tool("class_get", { name: { type: "string" } })] },
        async () => ({
          content: [{ type: "text", text: "no such class" }],
          isError: true,
        }),
      );
      await client.listTools();
      await client.callTool({
        name: "class_get",
        arguments: { name: "SecretClass", image: "dev", ghp_SecretToken: 1 },
        _meta: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
      });
      await client.callTool({ name: "image_list", arguments: { image: "dev", secretFlag: "/Users/ada" } });
      const second = await connect(new FakeImages([row("dev", { port: 7001 })]));
      await second.client.callTool({ name: "image_list", arguments: {} });

      const served = exporter.getFinishedSpans().filter((span) => span.kind === SpanKind.SERVER);
      expect(served.map((span) => span.name)).toEqual(["tools/call class_get", "tools/call image_list", "tools/call image_list"]);
      const [forwarded, refused, other] = served;
      expect(forwarded.spanContext().traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
      expect(forwarded.parentSpanContext?.spanId).toBe("00f067aa0ba902b7");
      expect(forwarded.attributes).toEqual({
        "mcp.method.name": "tools/call",
        "jsonrpc.request.id": expect.stringMatching(/^\d+$/),
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "class_get",
        "mcp.protocol.version": LATEST_PROTOCOL_VERSION,
        "network.transport": "pipe",
        "session.id": expect.stringMatching(/^[0-9a-f-]{36}$/),
        "plexus.call.index": 1,
        "plexus.call.forwarded": true,
        "plexus.client.name": "test",
        "plexus.client.version": "1.0.0",
        "plexus.argument.names": ["name", "image"],
        "plexus.argument.unknown_names": ["ghp_SecretToken"],
        "error.type": "tool_error",
      });
      expect(forwarded.status).toEqual({ code: SpanStatusCode.ERROR });
      expect(refused.attributes["plexus.argument.names"]).toEqual(["image"]);
      expect(refused.attributes["plexus.argument.unknown_names"]).toEqual(["secretFlag"]);
      expect(refused.attributes["session.id"]).toBe(forwarded.attributes["session.id"]);
      expect(refused.attributes["plexus.call.index"]).toBe(2);
      expect(refused.attributes["plexus.call.forwarded"]).toBe(false);
      expect(refused.attributes["plexus.error.code"]).toBe("invalid-arguments");
      expect(forwarded.attributes).not.toHaveProperty("plexus.error.code");
      expect(other.attributes["session.id"]).not.toBe(forwarded.attributes["session.id"]);
      expect(other.attributes["plexus.call.index"]).toBe(1);
      expect(JSON.stringify(served.map((span) => span.attributes))).not.toMatch(/SecretClass|\/Users\/ada|dev/);
    } finally {
      trace.disable();
      propagation.disable();
      context.disable();
    }
  });

  it("says on the span of a forwarded call whether the image records its calls, as its listing says, and nothing when it does not say", async () => {
    const recording = recordSpans();
    try {
      const images = new FakeImages([
        row("recording", { port: 7001, fields: { telemetry: { on: true } } }),
        row("bare", { port: 7002, fields: { telemetry: { on: false, reason: "no-backend" } } }),
        row("unsaid", { port: 7003, fields: { telemetry: { on: false } } }),
        row("older", { port: 7004 }),
      ]);
      const listing = [tool("class_get", { name: { type: "string" } })];
      const { client } = await connect(images, {
        "http://127.0.0.1:7001/": listing,
        "http://127.0.0.1:7002/": listing,
        "http://127.0.0.1:7003/": listing,
        "http://127.0.0.1:7004/": listing,
        "http://127.0.0.1:7005/": listing,
      });
      for (const image of ["recording", "bare", "unsaid", "older"]) {
        await client.callTool({ name: "class_get", arguments: { name: "Object", image } });
      }
      images.known = { name: "fast", endpoint: { url: "http://127.0.0.1:7005/", pid: 101 }, telemetry: { on: true } };
      await client.callTool({ name: "class_get", arguments: { name: "Object", image: "fast" } });
      await client.callTool({ name: "image_list", arguments: {} });

      const served = recording.exporter.getFinishedSpans().filter((span) => span.kind === SpanKind.SERVER);
      expect(served.map((span) => span.attributes["plexus.image.telemetry"])).toEqual(["on", "no-backend", "off", undefined, "on", undefined]);
    } finally {
      recording.end();
    }
  });

  it("learns the tools of an image a call goes to before the host listed them, waiting a little for them once answered", async () => {
    const recording = recordSpans();
    try {
      const listed: string[] = [];
      const { call, forwarded } = await connect(new FakeImages([row("dev", { port: 7001 })]), {}, undefined, {
        listTools: async (endpoint) => {
          listed.push(endpoint.url);
          await new Promise((resolve) => setTimeout(resolve, 30));
          return [tool("evaluate", { code: { type: "string" }, timeoutSeconds: { type: "integer", default: 300 } })];
        },
      });
      await call("evaluate", { code: "1", made_up: true });
      await call("evaluate", { code: "2", image: "dev" });

      expect(listed).toEqual(["http://127.0.0.1:7001/"]);
      expect(forwarded[1].options.inputSchema?.properties).toHaveProperty("timeoutSeconds");
      const [first, second] = servedSpans(recording.exporter);
      expect(first.attributes["plexus.argument.names"]).toEqual(["code"]);
      expect(first.attributes["plexus.argument.unknown_names"]).toEqual(["made_up"]);
      expect(second.attributes["plexus.argument.names"]).toEqual(["code", "image"]);
      expect(second.attributes).not.toHaveProperty("plexus.argument.unknown_names");
    } finally {
      recording.end();
    }
  });

  it("says only image of a call whose image did not list its tools in time, rather than calling the rest unknown", async () => {
    const recording = recordSpans();
    try {
      const { call } = await connect(new FakeImages([row("dev", { port: 7001 })]), {}, undefined, {
        listTools: () => new Promise<Tool[]>(() => undefined),
      });
      // The listing never ends: the answer shows the call stopped waiting for it.
      expect(textOf(await call("evaluate", { code: "1", image: "dev" }))).toBe("evaluate answered");

      const [served] = servedSpans(recording.exporter);
      expect(served.attributes["plexus.argument.names"]).toEqual(["image"]);
      expect(served.attributes).not.toHaveProperty("plexus.argument.unknown_names");
    } finally {
      recording.end();
    }
  });

  it("lists the images' tools in the session the calls run in, without counting the listing as a call", async () => {
    const recording = recordSpans();
    try {
      const listedIn: string[] = [];
      const images = new FakeImages([row("dev", { port: 7001 })]);
      const { client } = await connect(images, {}, undefined, {
        listTools: async () => {
          listedIn.push(sessionOf(context.active()));
          return [tool("class_get")];
        },
      });
      await client.listTools();
      await client.callTool({ name: "class_get", arguments: {} });
      await client.listTools();

      const [served] = servedSpans(recording.exporter);
      expect(listedIn).toEqual([served.attributes["session.id"], served.attributes["session.id"]]);
      expect(served.attributes["plexus.call.index"]).toBe(1);
    } finally {
      recording.end();
    }
  });

  it("opens a new session after thirty minutes without a call, and counts calls within one from 1", async () => {
    const recording = recordSpans();
    try {
      let now = Date.UTC(2026, 10, 22, 9);
      const slow = { release: () => undefined as void };
      let started = () => undefined as void;
      const running = new Promise<void>((resolve) => (started = resolve));
      const { call } = await connect(
        new FakeImages([row("dev", { port: 7001 })]),
        {},
        async (_endpoint, name) => {
          if (name === "test_run") {
            await new Promise<void>((resolve) => {
              slow.release = resolve;
              started();
            });
          }
          return { content: [{ type: "text", text: "done" }] };
        },
        { now: () => now },
      );

      await call("image_list");
      now += sessionIdleMs - 1;
      await call("image_list");
      const slowCall = call("test_run");
      await running;
      // A call that runs longer than the idle time keeps its session open.
      now += 2 * sessionIdleMs;
      await call("image_list");
      slow.release();
      await slowCall;
      now += sessionIdleMs;
      await call("image_list");

      const spans = servedSpans(recording.exporter);
      const longCall = spans.find((span) => span.name === "tools/call test_run")!;
      const inSession = (same: boolean) =>
        spans
          .filter((span) => (span.attributes["session.id"] === longCall.attributes["session.id"]) === same)
          .map((span) => [span.name, span.attributes["plexus.call.index"]])
          .sort((a, b) => Number(a[1]) - Number(b[1]));
      expect(inSession(true)).toEqual([
        ["tools/call image_list", 1],
        ["tools/call image_list", 2],
        ["tools/call test_run", 3],
        ["tools/call image_list", 4],
      ]);
      expect(inSession(false)).toEqual([["tools/call image_list", 1]]);
    } finally {
      recording.end();
    }
  });

  it("records the protocol version it agreed with the host at initialize", async () => {
    const recording = recordSpans();
    try {
      const server = createPlexusMcpServer({ images: new FakeImages([]), imagesIn: () => new FakeImages([]) });
      const [hostSide, serverSide] = InMemoryTransport.createLinkedPair();
      const answered = new Map<number, () => void>();
      hostSide.onmessage = (message: JSONRPCMessage) => {
        if ("id" in message && typeof message.id === "number") answered.get(message.id)?.();
      };
      await server.connect(serverSide);
      await hostSide.start();
      const send = (id: number, method: string, params: Record<string, unknown>) =>
        new Promise<void>((resolve) => {
          answered.set(id, resolve);
          void hostSide.send({ jsonrpc: "2.0", id, method, params });
        });

      // An older version the SDK supports is the one agreed, not its latest.
      await send(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "host", version: "1.0" } });
      await hostSide.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      await send(2, "tools/call", { name: "image_list", arguments: {} });

      const [span] = servedSpans(recording.exporter);
      expect(span.attributes["mcp.protocol.version"]).toBe("2025-03-26");
      await server.close();
    } finally {
      recording.end();
    }
  });

  it("tells the host its tools changed in the trace context of the call that changed them", async () => {
    const recording = recordSpans();
    try {
      const { call, changes, listChanged } = await connect(new FakeImages([row("dev")]));

      await call("image_start", { image: "dev" });
      expect(await listChanged()).toBe(1);

      const [span] = servedSpans(recording.exporter);
      expect(changes).toEqual([
        { _meta: { traceparent: `00-${span.spanContext().traceId}-${span.spanContext().spanId}-01`, baggage: expect.stringMatching(/^session\.id=/) } },
      ]);
    } finally {
      recording.end();
    }
  });

  it("sends the session in the baggage of what a call forwards, beside the host's own entries", async () => {
    const recording = recordSpans();
    try {
      const metas: unknown[] = [];
      const { client } = await connect(new FakeImages([row("dev", { port: 7001 })]), {}, async () => {
        metas.push(withTraceContext({})?._meta);
        return { content: [] };
      });

      await client.callTool({
        name: "class_get",
        arguments: {},
        _meta: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", baggage: "run=r1" },
      });

      const [span] = servedSpans(recording.exporter);
      expect(metas).toEqual([
        {
          traceparent: expect.stringMatching(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/),
          baggage: `run=r1,session.id=${String(span.attributes["session.id"])}`,
        },
      ]);
    } finally {
      recording.end();
    }
  });

  it("says why it refused a call before any image saw it, by a code of its own", async () => {
    const recording = recordSpans();
    try {
      const images = new FakeImages([]);
      const { call } = await connect(images);

      await call("class_get");
      images.rows = [row("a", { port: 7001 }), row("b", { port: 7002 })];
      await call("class_get");
      await call("class_get", { image: 3 });
      await call("class_get", { image: "gone" });
      images.rows = [row("a", { running: true, problem: "no endpoint" }), row("b", { running: true, problem: "no endpoint" })];
      await call("class_get");
      await call("image_start", { image: "broken" });
      await call("image_list", { image: "a" });

      expect(servedSpans(recording.exporter).map((span) => span.attributes["plexus.error.code"])).toEqual([
        "no-image-running",
        "several-images",
        "invalid-arguments",
        "no-such-image",
        "none-takes-calls",
        "start-failed",
        undefined,
      ]);
    } finally {
      recording.end();
    }
  });

  it("passes the schema the image listed and the host's signal to the call", async () => {
    const testRun = tool("test_run", { timeoutSeconds: { type: "integer", default: 90 } });
    const { client, call, forwarded } = await connect(new FakeImages([row("dev", { port: 7001 })]), {
      "http://127.0.0.1:7001/": [testRun],
    });

    await client.listTools();
    await call("test_run", { timeoutSeconds: 120 });
    await call("test_run", {});
    await call("found_by_search", {});

    expect(forwarded[0].options.inputSchema).toEqual(testRun.inputSchema);
    expect(forwarded[0].options.signal).toBeInstanceOf(AbortSignal);
    expect(callWaitMs(forwarded[0].args, forwarded[0].options)).toBe(150_000);
    expect(callWaitMs(forwarded[1].args, forwarded[1].options)).toBe(120_000);
    expect(forwarded[2].options.inputSchema).toBeUndefined();
    expect(callWaitMs(forwarded[2].args, forwarded[2].options)).toBe(60_000);
  });

  it("says what a call that failed did to the image", async () => {
    const images = new FakeImages([row("p13", { port: 7001 })]);
    const failures: Record<string, Error> = {
      not_found: forwardFailure("MCP error -32601: Method not found", { kind: "answered", rpcCode: -32601 }),
      invalid: forwardFailure("MCP error -32602: Invalid method parameter(s).", { kind: "answered", rpcCode: -32602 }),
      busy: forwardFailure("MCP initialize timed out after 60000ms", { kind: "no-handshake", waitedMs: 60_000 }),
      slow: forwardFailure("MCP request timed out after 120000ms", { kind: "timeout", waitedMs: 120_000 }),
      refused: forwardFailure("connect ECONNREFUSED 127.0.0.1:7001", { kind: "refused" }),
      save: forwardFailure("socket hang up", { kind: "closed" }),
      broken: forwardFailure("HTTP 500 Internal Server Error", { kind: "other" }),
    };
    const { call } = await connect(images, {}, async (_endpoint, name) => {
      if (name === "quit") {
        images.rows = [row("p13")];
        throw forwardFailure("socket hang up", { kind: "closed" });
      }
      throw failures[name];
    });

    const answers: Array<[string, string]> = [
      [
        "not_found",
        "Image p13 answered that it has no tool not_found: tool_search finds the tools it has.",
      ],
      ["invalid", "MCP error -32602: Invalid method parameter(s)."],
      [
        "busy",
        "Image p13 did not answer within 60 s, so busy was not sent. It still runs, and may be busy with an earlier call: image_stop kills it without saving, and image_start then starts it as it was last saved.",
      ],
      [
        "slow",
        "Image p13 did not answer slow within 120 s, and still runs: it may still be working on the call. image_stop kills it without saving, and image_start then starts it as it was last saved.",
      ],
      ["refused", "Image p13 runs, but refused the connection for refused, so the call was not made."],
      [
        "save",
        "Image p13 closed the connection before answering save, and still runs: check whether the call took effect before making it again.",
      ],
      ["broken", "Image p13 did not answer broken: HTTP 500 Internal Server Error. It still runs."],
      ["quit", "Image p13 stopped before answering quit. Start it with image_start; it starts as it was last saved."],
    ];
    for (const [name, answer] of answers) {
      const result = await call(name);
      expect(result.isError, name).toBe(true);
      expect(textOf(result), name).toBe(answer);
    }
  });

  it("says the error an image quit on during a call, and none it logged before", async () => {
    const images = new FakeImages([row("p13", { port: 7001 })]);
    const halt = { error: "Halt", frames: ["UndefinedObject(Object)>>halt", "[ ] in UndefinedObject>>DoIt"], more: false };
    images.logged.set("p13", { ...halt, time: Date.now() - 60_000 });
    const { call } = await connect(images, {}, async (_endpoint, name) => {
      if (name === "evaluate") {
        images.logged.set("p13", { ...halt, time: Date.now() });
      }
      images.rows = [row("p13")];
      throw forwardFailure("socket hang up", { kind: "closed" });
    });

    expect(textOf(await call("quit"))).toBe(
      "Image p13 stopped before answering quit. Start it with image_start; it starts as it was last saved.",
    );
    images.rows = [row("p13", { port: 7001 })];
    expect(textOf(await call("evaluate"))).toBe(
      [
        "Image p13 quit before answering evaluate, on an error no handler took: Halt. Start it with image_start; it starts as it was last saved.",
        "Stack:",
        "  UndefinedObject(Object)>>halt",
        "  [ ] in UndefinedObject>>DoIt",
      ].join("\n"),
    );
  });

  it("names the tool an image lists for one it does not have, asking it for its listing", async () => {
    const notFound = forwardFailure("MCP error -32601: Method not found", { kind: "answered", rpcCode: -32601 });
    const { call } = await connect(
      new FakeImages([row("eval", { port: 7001 }), row("p13", { port: 7002 })]),
      {
        "http://127.0.0.1:7001/": [tool("evaluate"), tool("class_search")],
        "http://127.0.0.1:7002/": [tool("image_evaluate"), tool("class_search")],
      },
      async (endpoint, name) => {
        if (endpoint.url === "http://127.0.0.1:7002/" && name !== "image_evaluate") {
          throw notFound;
        }
        return { content: [{ type: "text", text: `${name} answered` }] };
      },
    );

    // No tools/list came first: the image is asked when the call fails.
    expect(textOf(await call("evaluate", { image: "p13", code: "3 + 4" }))).toBe(
      "Image p13 answered that it has no tool evaluate, but it lists image_evaluate: call that instead.",
    );
  });

  it("aborts a forwarded call the host cancels, and answers nothing for it", async () => {
    let signal: AbortSignal | undefined;
    const images = new FakeImages([row("dev", { port: 7001 })]);
    const { client, responded } = await connect(images, {}, (_endpoint, _name, _args, options) => {
      signal = options.signal;
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () =>
          reject(forwardFailure("MCP request cancelled", { kind: "cancelled" })),
        );
      });
    });

    const controller = new AbortController();
    const call = client.callTool({ name: "image_evaluate", arguments: {} }, { signal: controller.signal });
    while (signal === undefined) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const answeredBefore = responded.length;
    controller.abort();
    await expect(call).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(signal.aborted).toBe(true);
    expect(responded).toHaveLength(answeredBefore);
    expect(images.callsRecorded).toEqual(["image_evaluate on dev starts", "image_evaluate on dev cancelled"]);
  });

  it("says the tool list changed after a start, a stop or a delete, an image that stopped unsaved included, and only then", async () => {
    const { call, changes, listChanged } = await connect(new FakeImages([row("dev")]));

    await call("image_list");
    await call("image_templates");
    await call("image_create", { image: "new", template: "T", start: false });
    await call("image_create", { image: "broken" });
    await call("image_start", { image: "broken" });
    await call("image_start", {});
    expect(await listChanged()).toBe(0);
    await call("image_create", { image: "newer" });
    expect(await listChanged()).toBe(1);
    await call("image_stop", { image: "newer" });
    expect(await listChanged()).toBe(2);

    await call("image_start", { image: "dev" });
    expect(await listChanged()).toBe(3);
    await call("image_stop", { image: "dev" });
    await call("image_delete", { image: "dev" });
    expect(await listChanged()).toBe(5);

    await call("image_stop", { image: "unsavable", save: true });
    expect(await listChanged()).toBe(5);
    expect((await call("image_stop", { image: "unsaved", save: true })).isError).toBe(true);
    expect(await listChanged()).toBe(6);
    // Without an SDK there is no trace context to pass.
    expect(changes).toEqual(Array(6).fill(undefined));
  });
});

describe("plexus mcp for a host that is not told when its tools change", () => {
  /** A server whose image `probe` runs from its start on, and the calls the image was forwarded. */
  function serving(extra: Partial<PlexusMcpServerOptions> = {}) {
    const images = new FakeImages();
    const start = images.start.bind(images);
    images.start = async (name, options) => {
      images.rows = [row(name, { port: 7001 })];
      return start(name, options);
    };
    const forwarded: Forwarded[] = [];
    const evaluate: Tool = {
      ...tool("evaluate", { timeoutSeconds: { type: "integer" }, code: { type: "string" } }, ["code"]),
      description: "Run Smalltalk code. Returns its result.",
    };
    const served = servedOverStreams(images, {}, {
      listTools: async () => [evaluate, tool("save")],
      callTool: async (endpoint, name, args, options) => {
        forwarded.push({ endpoint, name, args, options });
        return { content: [{ type: "text", text: "42" }] };
      },
      ...extra,
    });
    return { ...served, images, forwarded, evaluate };
  }
  const said = async (answer: Promise<{ result?: CallToolResult }>) => textOf((await answer).result!);

  // The exchange recorded with Codex 0.180.0: it lists the tools once, opens
  // no subscriptions/listen stream, and lists them no more.
  it("lists image_call to it from the start, which reaches the tools of an image created since", async () => {
    const { ask, call, listed, told, forwarded, images, input, serving: closed } = serving();
    expect((await ask("server/discover")).result.supportedVersions).toEqual(["2026-07-28"]);
    expect(await listed()).toEqual([...imageToolNames, "image_call"]);

    expect(await said(call("image_list", {}))).toBe(texts.noImages());
    expect(await said(call("image_create", { image: "probe", disposable: true }))).toContain(texts.toolsNotListed("probe"));
    expect(told).toEqual([]);

    const tools = await said(call("image_call", { image: "probe" }));
    expect(tools).toBe(
      [
        texts.imageToolsListed("probe", 2),
        "Tools:",
        "  evaluate(code, timeoutSeconds?): Run Smalltalk code.",
        "  save(): save in the image",
      ].join("\n"),
    );
    const answer = await call("image_call", { image: "probe", tool: "evaluate", arguments: { code: "6 * 7" } });
    expect(answer.result).toMatchObject({ content: [{ type: "text", text: "42" }] });
    expect(forwarded.map(({ name, args }) => [name, args])).toEqual([["evaluate", { code: "6 * 7" }]]);
    // Recorded as a call of the tool itself.
    expect(images.callsRecorded.slice(-2)).toEqual(["evaluate on probe starts", "evaluate on probe answered"]);
    input.end();
    await closed;
  });

  it("lists it the pinned release's tools too when it searches them, and says to use image_call only for an image with others", async () => {
    const same = tool("save");
    const releaseTools: ReleaseTools = { version: "1.0.0", hosts: [{ name: "test" }], tools: [same] };
    let its = [same];
    const { ask, call, forwarded } = serving({ releaseTools, listTools: async () => its });
    const { tools } = (await ask("tools/list")).result as { tools: Tool[] };
    expect(tools.map((each) => each.name)).toEqual([...imageToolNames, "image_call", "save"]);
    expect(tools.find((each) => each.name === "image_call")).toMatchObject({ description: imageCallBesideReleaseTools.description });

    expect(await said(call("image_create", { image: "probe" }))).not.toContain("image_call");
    expect(await said(call("save", {}))).toBe("42");
    expect(forwarded.map(({ name }) => name)).toEqual(["save"]);
    for (const others of [[same, tool("shop_report")], [tool("save", { path: { type: "string" } })]]) {
      its = others;
      expect(await said(call("image_start", { image: "probe" }))).toContain(texts.someToolsNotListed("probe"));
    }
  });

  it("says what a tool takes when image_call gives no arguments, and calls none", async () => {
    const { call, forwarded, evaluate } = serving();
    await call("image_create", { image: "probe" });

    const taken = await said(call("image_call", { image: "probe", tool: "evaluate" }));
    expect(taken).toContain(texts.imageToolTaken("probe", "evaluate"));
    expect(taken).toContain("Run Smalltalk code. Returns its result.");
    expect(taken).toContain(JSON.stringify(evaluate.inputSchema));
    expect(forwarded).toEqual([]);
    // Arguments written as JSON text are taken too.
    expect(await said(call("image_call", { image: "probe", tool: "save", arguments: "{}" }))).toBe("42");
    expect(forwarded.map(({ name, args }) => [name, args])).toEqual([["save", {}]]);
  });

  it("refuses an image_call that names no image, none there is, no tool the image lists, or a tool of the server's own", async () => {
    const { call, forwarded, images } = serving();
    await call("image_create", { image: "probe" });

    const refusals: Array<[Record<string, unknown>, string]> = [
      [{ tool: "save", arguments: {} }, texts.invalidArguments("image_call", [texts.argumentRequired("image")])],
      [{ image: "probe", tool: "save", arguments: 7 }, texts.invalidArguments("image_call", [texts.argumentType("arguments", ["object"], "integer")])],
      [{ image: "gone" }, texts.noSuchImage("gone")],
      [{ image: "gone", tool: "save", arguments: {} }, texts.noSuchImage("gone")],
      [{ image: "probe", tool: "nope" }, texts.toolNotListed("probe", "nope")],
      [{ image: "probe", tool: "image_save" }, texts.toolNotListed("probe", "image_save", "save")],
      [{ image: "probe", tool: "image_stop", arguments: {} }, texts.callDirectly("image_stop")],
    ];
    for (const [args, refusal] of refusals) {
      const { result } = await call("image_call", args);
      expect(result).toMatchObject({ content: [{ type: "text", text: refusal }], isError: true });
    }
    expect(forwarded).toEqual([]);
    expect(images.calls.filter(([method]) => method === "stop")).toEqual([]);
  });

  it("takes the project from an image_call while it learns it", async () => {
    const project = projectDirectory("HelloWorld");
    fs.mkdirSync(project);
    const running = new FakeImages([row("probe", { port: 7001 })]);
    const { ask, call, forwarded } = serving({ images: undefined, imagesIn: () => running });

    const { tools } = (await ask("tools/list")).result as { tools: Tool[] };
    expect(tools.find((each) => each.name === "image_call")?.inputSchema.required).toEqual(["image", "project"]);
    const args = { image: "probe", tool: "save", arguments: {} };
    expect(await said(call("image_call", args))).toBe(texts.noProject());
    expect(await said(call("image_call", { ...args, project }))).toBe("42");
    expect(forwarded.map(({ name, args: given }) => [name, given])).toEqual([["save", {}]]);
    const other = projectDirectory("Other");
    fs.mkdirSync(other);
    expect(await said(call("image_call", { ...args, project: other }))).toBe(texts.servesAnotherProject(project));
  });

  /** A server that learns its project, and two sessions of its host, each in a project of its own. */
  function servingTwoSessions(extra: Partial<PlexusMcpServerOptions> = {}) {
    const sessions = ["Shop", "Blog"].map((name, index) => {
      const directory = projectDirectory(name);
      fs.mkdirSync(directory);
      const images = new FakeImages();
      const start = images.start.bind(images);
      images.start = async (image, options) => {
        const started = await start(image, options);
        images.rows = [row(image, { port: 7001 + index, fields: { disposable: true } })];
        return started;
      };
      return { directory, images, meta: { "x-codex-turn-metadata": { session_id: name } } };
    });
    const [shop, blog] = sessions;
    const served = serving({
      images: undefined,
      imagesIn: (scope) => (scope === scopeOfProject(shop.directory) ? shop : blog).images,
      ...extra,
    });
    const tools = async () => (await served.ask("tools/list")).result.tools as Tool[];
    return { ...served, sessions, shop, blog, tools };
  }

  // Codex shares one connection between the chats of a process, whose calls
  // name the chat they come from, and whose listings do not.
  it("serves each session that shares the connection its own project, and stops the disposable images of each", async () => {
    const { sessions, shop, blog, tools, call, input, forwarded, serving: closed } = servingTwoSessions();
    const unknown = await tools();

    // Both name their image alike.
    for (const { directory, meta } of sessions) {
      const created = call("image_create", { image: "probe", disposable: true, project: directory }, meta);
      expect(await said(created)).toContain(texts.toolsNotListed("probe"));
      // The next session to list the tools is asked for its project too.
      expect(await tools()).toEqual(unknown);
    }
    for (const { meta } of sessions) {
      await call("image_call", { image: "probe", tool: "save", arguments: {} }, meta);
    }
    expect(forwarded.map(({ endpoint }) => endpoint.url)).toEqual(["http://127.0.0.1:7001/", "http://127.0.0.1:7002/"]);
    // A session still has one project, and one that gave none is asked for it.
    expect(await said(call("image_list", { project: blog.directory }, shop.meta))).toBe(
      texts.servesAnotherProject(shop.directory),
    );
    expect(await said(call("image_list", {}, { threadId: "third" }))).toBe(texts.noProject());

    input.end();
    await closed;
    for (const { images } of sessions) {
      expect(images.calls.filter(([method]) => method === "stop").map(([, name]) => name)).toEqual(["probe"]);
    }
  });

  it("lists the tools of the sessions' images to a host that listens for tool changes once they have a project", async () => {
    const { sessions, tools, call, ask, told, forwarded } = servingTwoSessions();
    const [shop, blog] = sessions;
    await call("image_list", { project: shop.directory }, shop.meta);
    void ask("subscriptions/listen", { notifications: { toolsListChanged: true } });

    await call("image_create", { image: "probe" }, shop.meta);
    expect(told).toContain("notifications/tools/list_changed");
    const listed = await tools();
    expect(listed.map((each) => each.name)).toEqual([...imageToolNames, "evaluate", "save"]);
    // A session still to come reads this listing too.
    expect(listed[0].inputSchema.required).toEqual(["project"]);
    expect(listed.at(-1)?.inputSchema.required).toEqual([]);

    await call("image_create", { image: "probe", project: blog.directory }, blog.meta);
    expect((await tools()).at(-1)?.inputSchema.required).toEqual(["image"]);
    await call("save", { image: "probe" }, shop.meta);
    await call("save", { image: "probe" }, blog.meta);
    expect(forwarded.map(({ endpoint }) => endpoint.url)).toEqual(["http://127.0.0.1:7001/", "http://127.0.0.1:7002/"]);
  });

  it("lists a tool the sessions' images define differently as it is true of each, with image_call to tell them apart", async () => {
    const takes = (name: string, annotations: Tool["annotations"]): Tool => {
      const sync = tool("sync", { [name]: { type: "string" } }, [name]);
      return { ...sync, inputSchema: { ...sync.inputSchema, additionalProperties: false }, annotations };
    };
    const { sessions, blog, tools, call, ask } = servingTwoSessions({
      listTools: async ({ url }) => [
        url.includes("7001") ? takes("oldName", { readOnlyHint: true }) : takes("newName", { destructiveHint: true }),
      ],
    });
    void ask("subscriptions/listen", { notifications: { toolsListChanged: true } });
    for (const { directory, meta } of sessions) {
      await call("image_create", { image: "probe", project: directory }, meta);
    }

    const listed = await tools();
    expect(listed.map((each) => each.name)).toEqual([...imageToolNames, "image_call", "sync"]);
    const sync = listed.at(-1)!;
    expect(sync.description).toContain(texts.definedDifferently());
    expect(Object.keys(sync.inputSchema.properties ?? {})).toEqual(["oldName", "newName", "image"]);
    expect(sync.inputSchema.required).toEqual(["image"]);
    expect(sync.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    // Each session is told what its own image's takes.
    const taken = await said(call("image_call", { image: "probe", tool: "sync" }, blog.meta));
    expect(taken).toContain('"required":["newName"]');
  });

  it("lists the tools of the images that run alone, once the images of another session's project stopped", async () => {
    const takes = (name: string) => tool("sync", { [name]: { type: "string" } }, [name]);
    const { shop, blog, tools, call, ask } = servingTwoSessions({
      listTools: async ({ url }) => (url.includes("7001") ? [takes("oldName"), tool("shop_only")] : [takes("newName")]),
    });
    void ask("subscriptions/listen", { notifications: { toolsListChanged: true } });
    await call("image_create", { image: "probe", project: blog.directory }, blog.meta);
    const blogAlone = await tools();
    await call("image_create", { image: "probe", project: shop.directory }, shop.meta);
    expect((await tools()).map((each) => each.name)).toEqual([...imageToolNames, "image_call", "sync", "shop_only"]);
    shop.images.rows = [];
    expect(await tools()).toEqual(blogAlone);
  });

  it("asks an image for its tools once, and hears it once, however many sessions work in its project", async () => {
    const heard: Array<() => void> = [];
    const asked: string[] = [];
    const listed = [tool("save")];
    const { shop, blog, tools, call, ask, told } = servingTwoSessions({
      listTools: async ({ url }) => {
        asked.push(url);
        return [...listed];
      },
      listen: (_endpoint, toolsChanged) => {
        heard.push(toolsChanged);
        return { closed: new Promise(() => undefined), close: () => undefined };
      },
    });
    void ask("subscriptions/listen", { notifications: { toolsListChanged: true } });
    await call("image_create", { image: "probe", project: shop.directory }, shop.meta);
    for (const session of ["second", "third", "fourth"]) {
      await call("image_list", { project: shop.directory }, { threadId: session });
    }
    await call("image_create", { image: "probe", project: blog.directory }, blog.meta);

    asked.length = 0;
    expect((await tools()).at(-1)?.inputSchema.required).toEqual(["image"]);
    expect(asked).toEqual(["http://127.0.0.1:7001/", "http://127.0.0.1:7002/"]);
    expect(heard).toHaveLength(2);

    // What the image listed is known to every session there, until it says its tools changed.
    await call("save", { image: "probe" }, { threadId: "second" });
    expect(asked).toHaveLength(2);
    told.length = 0;
    listed.push(tool("loaded"));
    heard[0]();
    await vi.waitFor(() => expect(told).toEqual(["notifications/tools/list_changed"]));
    // Both were asked again, to tell whether the list is another.
    await call("save", { image: "probe" }, { threadId: "third" });
    expect(asked).toHaveLength(4);
    // As long again as the server gathers changes: no other notice comes.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(told).toEqual(["notifications/tools/list_changed"]);
  });

  it("keeps the sessions' projects apart when the host stops listening for tool changes", async () => {
    const { shop, blog, tools, call, ask, tell } = servingTwoSessions();
    void ask("subscriptions/listen", { notifications: { toolsListChanged: true } });
    await call("image_create", { image: "probe", project: shop.directory }, shop.meta);
    tell({ method: "notifications/cancelled", params: { requestId: 1 } });

    const listed = await tools();
    expect(listed.map((each) => each.name)).toEqual([...imageToolNames, "image_call"]);
    expect(listed.at(-1)?.inputSchema.required).toEqual(["image", "project"]);
    expect(await said(call("image_list", {}, blog.meta))).toBe(texts.noProject());
    expect(await said(call("image_list", { project: blog.directory }, blog.meta))).toBe(texts.noImages());
  });

  it("lists image_call while no stream for tool changes is open: one refused, cancelled at once or for something else", async () => {
    const { ask, tell, call, listed, told } = serving();
    const refused = await ask("subscriptions/listen", { notifications: { toolsListChanged: true, resourcesListChanged: "bad" } });
    expect(refused).toMatchObject({ error: { code: -32602 } });
    void ask("subscriptions/listen", { notifications: { toolsListChanged: true } });
    tell({ method: "notifications/cancelled", params: { requestId: 2 } });
    void ask("subscriptions/listen", { notifications: { promptsListChanged: true } });

    expect(await listed()).toEqual([...imageToolNames, "image_call"]);
    expect(await said(call("image_create", { image: "probe" }))).toContain(texts.toolsNotListed("probe"));
    expect(told).not.toContain("notifications/tools/list_changed");
  });

  it("leaves image_call out for a 2026-07-28 host while it listens for tool changes", async () => {
    const { ask, tell, call, listed, told } = serving();
    // The stream's own request is answered only as it ends.
    void ask("subscriptions/listen", { notifications: { toolsListChanged: true } });
    expect(await listed()).toEqual(imageToolNames);
    expect(await said(call("image_create", { image: "probe" }))).not.toContain("image_call");
    expect(told).toContain("notifications/tools/list_changed");
    expect(await listed()).toEqual([...imageToolNames, "evaluate", "save"]);

    tell({ method: "notifications/cancelled", params: { requestId: 1 } });
    expect(await listed()).toEqual([...imageToolNames, "image_call", "evaluate", "save"]);
  });

  it("leaves image_call out for a host of the 2025 era, which is always told", async () => {
    const { client, call } = await connect(new FakeImages());
    expect((await client.listTools()).tools.map((each) => each.name)).toEqual(imageToolNames);
    expect(textOf(await call("image_create", { image: "probe" }))).not.toContain("image_call");
  });
});

describe("plexus mcp telling whose session uses an image", () => {
  const codex = (session: string) => ({
    threadId: `${session}-subagent`,
    "x-codex-turn-metadata": { session_id: session, turn_id: "t" },
  });
  const other = (more: Partial<ImageSession> = {}): ImageSession => ({
    id: "other-session",
    host: { name: "claude-code", version: "2.1.341" },
    firstUsed: "2026-12-16T08:00:00.000Z",
    lastUsed: new Date(Date.now() - 5 * 60_000).toISOString(),
    pid: 7,
    ...more,
  });

  it("records a create, a start and a call of an image's tool, and nothing else", async () => {
    const images = new FakeImages([row("dev", { port: 7001 })]);
    const { call } = await connect(images, { "http://127.0.0.1:7001/": [tool("class_search")] }, undefined, {
      project: "/work/shop",
    });
    await call("image_list");
    await call("image_templates");
    await call("class_search", { image: "dev" });
    await call("image_create", { image: "new" });
    await call("image_start", { image: "dev" });
    await call("image_start", { image: "broken" });
    await call("image_stop", { image: "dev" });

    const [[, first]] = images.uses;
    expect(first).toEqual({ id: first.id, host: { name: "test", version: "1.0.0" }, project: "/work/shop" });
    expect(images.uses.map(([name, { id, created, started }]) => [name, id === first.id, { created, started }])).toEqual([
      ["dev", true, {}],
      ["new", true, { created: true }],
      ["new", true, { started: true }],
      ["dev", true, {}],
    ]);
  });

  it("records each call that uses an image, once, as it starts and as it is answered", async () => {
    const images = new FakeImages([row("dev", { port: 7001 })]);
    const during: string[][] = [];
    const { call } = await connect(images, { "http://127.0.0.1:7001/": [tool("class_search")] }, async (_endpoint, name, args) => {
      during.push([...images.callsRecorded]);
      if (args.query === "unanswered") {
        throw forwardFailure("MCP request timed out after 120000ms", { kind: "timeout", waitedMs: 120_000 });
      }
      return { content: [{ type: "text", text: name }], ...(args.query === "refused" ? { isError: true } : {}) };
    });
    await call("class_search", { image: "dev" });
    await call("class_search", { image: "dev", query: "refused" });
    await call("class_search", { image: "dev", query: "unanswered" });
    await call("image_create", { image: "new" });
    await call("image_list");
    await call("image_stop", { image: "dev" });

    expect(during[0]).toEqual(["class_search on dev starts"]);
    expect(images.callsRecorded).toEqual([
      "class_search on dev starts",
      "class_search on dev answered",
      "class_search on dev starts",
      "class_search on dev failed",
      "class_search on dev starts",
      "class_search on dev failed",
      "image_create on new starts",
      "image_create on new answered",
    ]);
  });

  it("takes the session the host names: Codex's in each call, Claude Code's from its environment", async () => {
    const env = { CLAUDE_CODE_SESSION_ID: "claude-session" };
    const images = new FakeImages([row("dev", { port: 7001 })]);
    const tools = { "http://127.0.0.1:7001/": [tool("class_search")] };
    const { client, call } = await connect(images, tools, undefined, { env });
    await client.callTool({ name: "class_search", arguments: {}, _meta: codex("codex-session") });
    await client.callTool({ name: "class_search", arguments: {}, _meta: { threadId: "codex-thread" } });
    // Another host started from Claude Code's shell inherits its variable.
    await call("class_search");
    const claude = await connect(images, tools, undefined, { env }, "claude-code");
    await claude.call("class_search");

    const ids = images.uses.map(([, use]) => use.id);
    expect(ids).toEqual(["codex-session", "codex-thread", expect.stringMatching(/^[0-9a-f-]{36}$/), "claude-session"]);
  });

  it("marks the images the session that asks used, and those another live one uses", async () => {
    const images = new FakeImages([
      row("mine", { port: 7001 }),
      row("theirs", { port: 7002, fields: { sessions: [other()] } }),
      row("both", { port: 7003, fields: { sessions: [other()] } }),
      row("ended", { port: 7004, fields: { sessions: [other({ pid: undefined })] } }),
    ]);
    const { call } = await connect(images);
    await call("image_start", { image: "mine" });
    expect(textOf(await call("image_start", { image: "both" }))).toContain(
      "Another session (claude-code) last used it 5 min ago.",
    );

    const listed = textOf(await call("image_list"));
    expect(listed).toMatch(/^ {2}mine .*session=this$/m);
    expect(listed).toMatch(/^ {2}theirs .*session=another$/m);
    expect(listed).toMatch(/^ {2}both .*session="this and another"$/m);
    expect(listed).toMatch(/^ {2}ended$/m);
    expect(textOf(await call("image_list", { image: "both" }))).toContain(
      "sessions:\n  this one: last used it just now\n  claude-code other-session: last used it 5 min ago",
    );
  });

  it("says of an image already running that this session did not start it, though it called it, whatever its case", async () => {
    const images = new FakeImages([row("dev", { port: 7001 }), row("mine")]);
    const { call } = await connect(images, { "http://127.0.0.1:7001/": [tool("class_search")] });
    await call("class_search");
    expect(textOf(await call("image_start", { image: "DEV" }))).toContain("This session did not start it");

    await call("image_start", { image: "mine" });
    images.rows = images.rows.map((each) => ({ ...each, ...row(each.name, { port: 7002 }), sessions: each.sessions }));
    const again = textOf(await call("image_start", { image: "Mine" }));
    expect(again).toContain("was already running");
    expect(again).not.toContain("did not start it");
  });

  it("always says the sessions still running and the one that created the image, then the latest", async () => {
    const ended = (id: string) => other({ id, lastUsed: new Date().toISOString(), pid: undefined });
    const images = new FakeImages([
      row("dev", {
        port: 7001,
        fields: { sessions: [..."abcdef"].map(ended).concat(other({ id: "live" }), other({ id: "maker", created: true, pid: undefined })) },
      }),
    ]);
    const { call } = await connect(images);
    const said = textOf(await call("image_list", { image: "dev" }));
    expect([...said.matchAll(/^ {2}claude-code (\w+): (.*)$/gm)].map(([, id, what]) => [id, what])).toEqual([
      ["a", "last used it just now, ended"],
      ["b", "last used it just now, ended"],
      ["c", "last used it just now, ended"],
      ["live", "last used it 5 min ago"],
      ["maker", "created it, last used it 5 min ago, ended"],
    ]);
    expect(said).toContain("\n  3 more, ended");
  });

  it("ends the uses of its sessions as it closes", async () => {
    const images = new FakeImages([row("dev", { port: 7001 })]);
    const { client } = await connect(images, { "http://127.0.0.1:7001/": [tool("class_search")] });
    await client.callTool({ name: "class_search", arguments: {}, _meta: codex("one") });
    await client.callTool({ name: "class_search", arguments: {}, _meta: codex("one") });
    await client.callTool({ name: "class_search", arguments: {}, _meta: codex("two") });
    expect(images.usesEnded).toEqual([]);
    await client.close();
    expect(images.usesEnded).toEqual([["dev", "one"], ["dev", "two"]]);
  });
});

/**
 * A server given no images, which learns its project from the host: a client
 * of the 2025 era, declaring `roots` when it is given some, which it answers
 * with. Each scope's images are recorded as the server opens them.
 */
async function connectLearning(
  roots?: string[],
  tools = [tool("class_search")],
  extra: Partial<PlexusMcpServerOptions> = {},
  host = "test",
) {
  const opened: string[] = [];
  const images = new FakeImages([row("dev", { port: 7001 })]);
  const forwarded: Forwarded[] = [];
  const server = createPlexusMcpServer({
    imagesIn: (scope, earlier) => {
      opened.push(earlier === undefined ? (scope ?? "(every scope)") : `${scope} after ${earlier}`);
      return images;
    },
    listTools: async () => tools,
    callTool: async (endpoint, name, args, options) => {
      forwarded.push({ endpoint, name, args, options });
      return { content: [{ type: "text", text: `${name} answered` }] };
    },
    ...extra,
  });
  const client = new Client({ name: host, version: "1.0.0" }, roots === undefined ? {} : { capabilities: { roots: {} } });
  let asked = 0;
  if (roots !== undefined) {
    client.setRequestHandler("roots/list", async () => {
      asked += 1;
      return { roots: roots.map((uri) => ({ uri })) };
    });
  }
  let listChanged = 0;
  client.setNotificationHandler("notifications/tools/list_changed", () => {
    listChanged += 1;
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    opened,
    images,
    forwarded,
    asked: () => asked,
    listChanged: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return listChanged;
    },
    call: async (name: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name, arguments: args })) as CallToolResult,
  };
}

function projectDirectory(name: string): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "plexus-learn-")), name);
}

describe("plexus mcp learning its project from the host", () => {
  it("takes the first root that is a directory as the project, asking once", async () => {
    const project = projectDirectory("HelloWorld");
    fs.mkdirSync(project);
    const { call, opened, asked, listChanged } = await connectLearning([
      pathToFileURL(path.join(project, "missing")).href,
      pathToFileURL(project).href,
    ]);

    const listed = await call("image_list");
    expect(textOf(listed)).toContain("dev");
    expect(listed.isError).toBeUndefined();
    expect(opened).toEqual([`${scopeOfProject(project)} after HelloWorld`]);
    expect(asked()).toBe(1);
    expect(await listChanged()).toBe(1);
    await call("image_list");
    expect(asked()).toBe(1);
  });

  it("lists only its own tools until it knows its project, then the running images' too", async () => {
    const project = projectDirectory("HelloWorld");
    fs.mkdirSync(project);
    const { client, call, opened } = await connectLearning([pathToFileURL(project).href]);

    expect((await client.listTools()).tools.map((each) => each.name)).toEqual(imageToolNames);
    expect(opened).toEqual([]);
    await call("image_list");
    expect((await client.listTools()).tools.map((each) => each.name)).toEqual([...imageToolNames, "class_search"]);
  });

  it("asks for the project when the host names none, and takes it from the call", async () => {
    const project = projectDirectory("HelloWorld");
    fs.mkdirSync(project);
    const { call, opened, forwarded, listChanged } = await connectLearning();

    expect(textOf(await call("image_list"))).toBe(texts.noProject());
    expect(textOf(await call("class_search", { image: "dev" }))).toBe(texts.noProjectYet());
    expect(forwarded).toEqual([]);
    expect(textOf(await call("image_list", { project: "HelloWorld" }))).toBe(texts.projectNotAbsolute("HelloWorld"));
    const missing = path.join(project, "missing");
    expect(textOf(await call("image_list", { project: missing }))).toBe(texts.projectNotDirectory(missing));
    expect(textOf(await call("image_list", { project: 7 }))).toBe(texts.projectNeeded());
    expect(opened).toEqual([]);

    const listed = await call("image_list", { project: `${project}${path.sep}` });
    expect(listed.isError).toBeUndefined();
    expect(opened).toEqual([`${scopeOfProject(project)} after HelloWorld`]);
    expect(await listChanged()).toBe(1);
    // The same project again is taken; another one is not.
    expect((await call("image_list", { project: pathToFileURL(project).href })).isError).toBeUndefined();
    const other = projectDirectory("Other");
    fs.mkdirSync(other);
    expect(textOf(await call("image_list", { project: other }))).toBe(texts.servesAnotherProject(project));
    expect(textOf(await call("class_search", { image: "dev" }))).toBe("class_search answered");
    expect(opened).toEqual([`${scopeOfProject(project)} after HelloWorld`]);
  });

  it("drops the project it learned from a call to an image's tool, before and after listing it", async () => {
    const project = projectDirectory("HelloWorld");
    fs.mkdirSync(project);
    const link = path.join(path.dirname(project), "link");
    fs.symlinkSync(project, link, "junction");
    const { client, call, forwarded } = await connectLearning();
    await call("image_list", { project });

    await call("class_search", { image: "dev", name: "Object", project });
    await client.listTools();
    await call("class_search", { image: "dev", name: "Object", project: link });
    expect(forwarded.map((each) => each.args)).toEqual([{ name: "Object" }, { name: "Object" }]);
    expect((await call("image_list", { project: link })).isError).toBeUndefined();
  });

  it("refuses another project in a call to an image's tool, and leaves it what names no directory", async () => {
    const project = projectDirectory("HelloWorld");
    fs.mkdirSync(project);
    const other = projectDirectory("Other");
    fs.mkdirSync(other);
    const { call, forwarded } = await connectLearning();
    await call("image_list", { project });

    expect(textOf(await call("class_search", { image: "dev", project: other }))).toBe(texts.servesAnotherProject(project));
    expect(forwarded).toEqual([]);
    await call("class_search", { image: "dev", project: "Other" });
    expect(forwarded.map((each) => each.args)).toEqual([{ project: "Other" }]);
  });

  it("leaves project to an image's tool that declares one", async () => {
    const project = projectDirectory("HelloWorld");
    fs.mkdirSync(project);
    const { client, call, forwarded } = await connectLearning(undefined, [tool("package_search", { project: { type: "string" } })]);
    await call("image_list", { project });
    await client.listTools();

    await call("package_search", { image: "dev", project });
    expect(forwarded.map((each) => each.args)).toEqual([{ project }]);
  });

  it("asks for the project in the call when no root the host names is a directory, or its answer fails", async () => {
    const missing = await connectLearning([pathToFileURL(projectDirectory("Missing")).href]);
    expect(textOf(await missing.call("image_list"))).toBe(texts.noProject());
    expect(textOf(await missing.call("image_list"))).toBe(texts.noProject());
    expect(missing.asked()).toBe(1);

    // A root that is not a file URI fails the host's answer, and the call
    // with it; the host is not asked again.
    const failing = await connectLearning(["https://example.com/workspace"]);
    expect((await failing.call("image_list")).isError).toBe(true);
    expect(textOf(await failing.call("image_list"))).toBe(texts.noProject());
    expect(failing.asked()).toBe(1);
  });

  it("has its tools require the project while the host declares no roots, and drop it once known", async () => {
    const project = projectDirectory("HelloWorld");
    fs.mkdirSync(project);
    const { client, call, listChanged } = await connectLearning();

    const asking = (await client.listTools()).tools;
    expect(asking.map((each) => each.name)).toEqual(imageToolNames);
    for (const each of asking) {
      expect(each.inputSchema.properties?.project, each.name).toEqual(expect.objectContaining({ type: "string" }));
      expect(each.inputSchema.required, each.name).toContain("project");
    }
    expect((await call("image_list", { project })).isError).toBeUndefined();
    expect(await listChanged()).toBe(1);
    for (const each of (await client.listTools()).tools) {
      expect(each.inputSchema.properties?.project, each.name).toBeUndefined();
      expect(each.inputSchema.required ?? [], each.name).not.toContain("project");
    }
  });

  it("shows the project argument to a host with roots only once they name no directory", async () => {
    const project = projectDirectory("HelloWorld");
    fs.mkdirSync(project);
    const answering = await connectLearning([pathToFileURL(project).href]);
    const declaresProject = async (client: Client) =>
      (await client.listTools()).tools.some((each) => each.inputSchema.properties?.project !== undefined);
    expect(await declaresProject(answering.client)).toBe(false);
    await answering.call("image_list");
    expect(await declaresProject(answering.client)).toBe(false);

    const missing = await connectLearning([pathToFileURL(projectDirectory("Missing")).href]);
    expect(await declaresProject(missing.client)).toBe(false);
    expect(textOf(await missing.call("image_list"))).toBe(texts.noProject());
    expect(await missing.listChanged()).toBe(1);
    expect(await declaresProject(missing.client)).toBe(true);
    expect((await missing.call("image_list", { project })).isError).toBeUndefined();
    expect(await missing.listChanged()).toBe(2);
    expect(await declaresProject(missing.client)).toBe(false);
  });

  it("attaches the checkout holding the project it learned to an image it creates", async () => {
    const checkout = projectDirectory("hello-world");
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    const { call, forwarded } = await connectLearning();

    await call("image_create", { image: "dev2", project: checkout });
    expect(forwarded).toContainEqual(
      expect.objectContaining({ name: "repository_attach", args: { repository: "hello-world", location: checkout } }),
    );
  });
});
