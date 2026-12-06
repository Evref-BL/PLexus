import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenForToolChanges } from "../../src/forward/listen.js";

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

/**
 * An image's endpoint that answers a listen request with `answer`, given the
 * response and the request's body and headers.
 */
async function endpoint(
  answer: (response: http.ServerResponse, body: Record<string, unknown>, headers: http.IncomingHttpHeaders) => void,
): Promise<string> {
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => answer(response, JSON.parse(body) as Record<string, unknown>, request.headers));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

const event = (message: object) => `data: ${JSON.stringify(message)}\n\n`;

describe("listening to an image", () => {
  it("asks only for tool list changes, in the client's name, and hears each until the image ends the stream", async () => {
    const asked: { body?: Record<string, unknown>; method?: unknown } = {};
    let changes = 0;
    let heard: () => void = () => undefined;
    const twice = new Promise<void>((resolve) => (heard = resolve));
    const url = await endpoint((response, body, headers) => {
      asked.body = body;
      asked.method = headers["mcp-method"];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(event({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { notifications: { toolsListChanged: true } } }));
      response.write(":\n\n");
      response.write(event({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }).slice(0, 20));
      response.write(event({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }).slice(20));
      response.write(event({ jsonrpc: "2.0", method: "notifications/prompts/list_changed" }));
      response.write(event({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }).replace(/\n/g, "\r\n"));
      void twice.then(() => response.end());
    });

    const listening = listenForToolChanges(url, () => {
      changes += 1;
      if (changes === 2) heard();
    }, { client: { name: "claude-code", version: "2.1.334" } });
    await listening.closed;

    expect(changes).toBe(2);
    expect(asked.method).toBe("subscriptions/listen");
    expect(asked.body).toMatchObject({
      method: "subscriptions/listen",
      params: {
        notifications: { toolsListChanged: true },
        _meta: { "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2.1.334" } },
      },
    });
  });

  it("ends at once when the image refuses the stream, or nothing listens", async () => {
    const url = await endpoint((response) => {
      response.writeHead(400, { "content-type": "application/json" }).end('{"jsonrpc":"2.0","id":null,"error":{"code":-32601,"message":"Method not found"}}');
    });
    let changes = 0;

    await listenForToolChanges(url, () => (changes += 1)).closed;
    await listenForToolChanges("http://127.0.0.1:1/", () => (changes += 1)).closed;
    expect(changes).toBe(0);
  });

  it("ends when closed, and hears nothing after", async () => {
    const toolsChanged = event({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    let streaming: (response: http.ServerResponse) => void = () => undefined;
    const stream = new Promise<http.ServerResponse>((resolve) => (streaming = resolve));
    let streamClosed = false;
    const url = await endpoint((response) => {
      response.on("close", () => (streamClosed = true));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(toolsChanged);
      streaming(response);
    });
    let changes = 0;

    const listening = listenForToolChanges(url, () => (changes += 1));
    const response = await stream;
    await vi.waitFor(() => expect(changes).toBe(1));
    listening.close();
    response.write(toolsChanged);
    await listening.closed;

    await vi.waitFor(() => expect(streamClosed).toBe(true));
    expect(changes).toBe(1);
  });
});
