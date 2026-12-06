import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { context, propagation, SpanKind, trace } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startTelemetry, tracesExport } from "../../src/telemetry/sdk.js";
import { inSpan } from "../../src/telemetry/trace.js";
import { plexusVersion } from "../../src/version.js";

const servers: http.Server[] = [];
let cache: string;

// What the SDK remembers of a collector goes to a cache of the test's own.
beforeEach(() => {
  cache = fs.mkdtempSync(path.join(os.tmpdir(), "plexus-otel-"));
  vi.stubEnv("XDG_CACHE_HOME", cache);
});

afterEach(async () => {
  fs.rmSync(cache, { recursive: true, force: true });
  trace.disable();
  propagation.disable();
  context.disable();
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

/** A collector that keeps what it is sent, and answers at once or `answerAfterMs` later. */
async function collector(answerAfterMs = 0) {
  const received: Array<{ path: string; type: string; body: Buffer }> = [];
  let answered = 0;
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({
        path: request.url ?? "",
        type: request.headers["content-type"] ?? "",
        body: Buffer.concat(chunks),
      });
      const answer = setTimeout(() => {
        answered += 1;
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      }, answerAfterMs);
      response.on("close", () => clearTimeout(answer));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received, answered: () => answered };
}

describe("what the environment asks of traces", () => {
  const endpoint = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" };

  it("is an OTLP export over HTTP once an endpoint is set, protobuf and two seconds unless told otherwise", () => {
    expect(tracesExport(endpoint)).toEqual({ protocol: "http/protobuf", timeoutMs: 2_000, batch: {} });
    expect(tracesExport({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://localhost:4318/v1/traces", OTEL_TRACES_EXPORTER: "otlp" })).toEqual({
      protocol: "http/protobuf",
      timeoutMs: 2_000,
      batch: {},
    });
    expect(tracesExport({ ...endpoint, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json", OTEL_EXPORTER_OTLP_TIMEOUT: "500" })).toEqual({
      protocol: "http/json",
      timeoutMs: 500,
      batch: {},
    });
    expect(tracesExport({ ...endpoint, OTEL_EXPORTER_OTLP_TIMEOUT: "soon" })?.timeoutMs).toBe(2_000);
  });

  it("carries the batch settings, which SDK 3's batch processor does not read from the environment itself", () => {
    expect(
      tracesExport({
        ...endpoint,
        OTEL_BSP_SCHEDULE_DELAY: "1000",
        OTEL_BSP_MAX_QUEUE_SIZE: "64",
        OTEL_BSP_MAX_EXPORT_BATCH_SIZE: "16",
      })?.batch,
    ).toEqual({ scheduledDelayMillis: 1_000, maxQueueSize: 64, maxExportBatchSize: 16 });
    expect(tracesExport({ ...endpoint, OTEL_BSP_SCHEDULE_DELAY: "soon" })?.batch).toEqual({});
  });

  it("is nothing without an endpoint, when disabled, for another exporter, or over gRPC", () => {
    for (const env of [
      {},
      { OTEL_TRACES_EXPORTER: "otlp" },
      { ...endpoint, OTEL_SDK_DISABLED: "true" },
      { ...endpoint, OTEL_TRACES_EXPORTER: "none" },
      { ...endpoint, OTEL_TRACES_EXPORTER: "console" },
      { ...endpoint, OTEL_EXPORTER_OTLP_PROTOCOL: "grpc" },
    ]) {
      expect(tracesExport(env), JSON.stringify(env)).toBeUndefined();
    }
  });
});

describe("the command's SDK", () => {
  it("is not installed when nothing asks for it", async () => {
    const telemetry = await startTelemetry({});

    expect(telemetry.within(() => trace.getTracer("t").startSpan("x").isRecording())).toBe(false);
    await telemetry.shutdown();
  });

  it("exports the command's spans under the caller's TRACEPARENT, naming PLexus and Node but not the host or the process", async () => {
    const { endpoint, received } = await collector();
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const parentId = "00f067aa0ba902b7";
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint);
    vi.stubEnv("OTEL_EXPORTER_OTLP_PROTOCOL", "http/json");
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "deployment.environment.name=test,service.name=renamed");
    vi.stubEnv("OTEL_SERVICE_NAME", "renamed");
    vi.stubEnv("TRACEPARENT", `00-${traceId}-${parentId}-01`);

    const telemetry = await startTelemetry(process.env);
    await telemetry.within(() => inSpan("plexus.image.start", SpanKind.INTERNAL, {}, async () => undefined));
    await telemetry.shutdown();

    expect(received.map((each) => [each.path, each.type])).toEqual([["/v1/traces", "application/json"]]);
    const sent = JSON.parse(received[0].body.toString("utf8")) as {
      resourceSpans: Array<{
        resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> };
        scopeSpans: Array<{ spans: Array<{ name: string; traceId: string; parentSpanId: string }> }>;
      }>;
    };
    const [resourceSpans] = sent.resourceSpans;
    const resource = Object.fromEntries(
      resourceSpans.resource.attributes.map((attribute) => [attribute.key, attribute.value.stringValue]),
    );
    expect(resource).toMatchObject({
      "service.name": "plexus",
      "service.version": plexusVersion,
      "os.type": expect.any(String),
      "process.runtime.name": "nodejs",
      "process.runtime.version": process.versions.node,
      "deployment.environment.name": "test",
    });
    expect(
      Object.keys(resource).filter(
        (key) => key.startsWith("host.") || (key.startsWith("process.") && !key.startsWith("process.runtime.")),
      ),
    ).toEqual([]);
    expect(resourceSpans.scopeSpans[0].spans).toMatchObject([
      { name: "plexus.image.start", traceId, parentSpanId: parentId },
    ]);
  });

  it("takes no parent from the environment in a process that serves, whose requests name their own", async () => {
    const { endpoint, received } = await collector();
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint);
    vi.stubEnv("OTEL_EXPORTER_OTLP_PROTOCOL", "http/json");
    vi.stubEnv("TRACEPARENT", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
    vi.stubEnv("BAGGAGE", "sentry-environment=production");

    const telemetry = await startTelemetry(process.env, { longLived: true });
    const baggage = telemetry.within(() => propagation.getBaggage(context.active()));
    await telemetry.within(() => inSpan("tools/call image_list", SpanKind.SERVER, {}, async () => undefined));
    await telemetry.shutdown();

    expect(baggage).toBeUndefined();
    const sent = JSON.parse(received[0].body.toString("utf8")) as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ traceId: string; parentSpanId?: string }> }> }>;
    };
    const [span] = sent.resourceSpans[0].scopeSpans[0].spans;
    expect(span.traceId).not.toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(span.parentSpanId ?? "").toBe("");
  });

  it("sends protobuf unless told otherwise", async () => {
    const { endpoint, received } = await collector();
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint);

    const telemetry = await startTelemetry(process.env);
    trace.getTracer("t").startSpan("x").end();
    await telemetry.shutdown();

    expect(received.map((each) => [each.path, each.type])).toEqual([["/v1/traces", "application/x-protobuf"]]);
  });

  it("ends within the export timeout when the collector answers late, and fails nothing", async () => {
    const { endpoint, received, answered } = await collector(700);
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint);
    vi.stubEnv("OTEL_EXPORTER_OTLP_TIMEOUT", "200");

    const telemetry = await startTelemetry(process.env);
    trace.getTracer("t").startSpan("x").end();
    await telemetry.shutdown();

    // Sent, and given up on: a shutdown waiting its usual second would have had the answer.
    expect(received).toHaveLength(1);
    expect(answered()).toBe(0);
  });
});
