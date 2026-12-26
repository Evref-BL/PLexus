import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { withProcessFailures } from "../../src/mcp/processFailures.js";
import { createPlexusMcpServer, type ImagesApi } from "../../src/mcp/server.js";
import type { ImageInfo } from "../../src/types.js";

const row: ImageInfo = { name: "dev", path: "/x/dev.image", state: "running", running: true, pids: [1], endpoint: { url: "http://127.0.0.1:7001/", pid: 1 } };
const failures = { failures: [{ error: "ZeroDivide", process: "probe", priority: 30, frames: ["SmallInteger>>/"], times: 1 }], others: 0 };
const told = "An error no handler took ended a process of image dev, and not the image:\nZeroDivide, in process probe, priority 30\n  SmallInteger>>/";

describe("a process that failed in an image", () => {
  it("is told once, after the answer of the call that ran or the next one, an error or not", async () => {
    let pending: typeof failures | undefined;
    const images = {
      list: async () => [row],
      answering: () => ({ name: "dev", endpoint: row.endpoint! }),
      callSent: () => ({ time: 0, crashFileSize: 0 }),
      imageEnd: async () => ({}),
      processFailures: () => {
        const taken = pending;
        pending = undefined;
        return taken;
      },
      used: () => undefined,
      callEnded: () => undefined,
      useEnded: () => undefined,
    } as unknown as ImagesApi;
    const server = createPlexusMcpServer({
      images,
      imagesIn: () => images,
      listTools: async () => [{ name: "evaluate", inputSchema: { type: "object" } }],
      listenForToolChanges: async () => undefined,
      callTool: async (_endpoint: unknown, _name: string, args: Record<string, unknown>) => {
        pending = args.fails ? failures : pending;
        if (args.breaks) {
          throw new Error("HTTP 500");
        }
        return { content: [{ type: "text", text: "5" }] };
      },
    } as unknown as Parameters<typeof createPlexusMcpServer>[0]);
    const client = new Client({ name: "test", version: "1" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(left), ("server" in server ? (server as never) : server).connect(right)]);
    const texts = async (args: Record<string, unknown>) =>
      ((await client.callTool({ name: "evaluate", arguments: args })).content as Array<{ text: string }>).map((item) => item.text);

    expect(await texts({ fails: true })).toEqual(["5", told]);
    expect(await texts({})).toEqual(["5"]);
    expect(await texts({ fails: true, breaks: true })).toEqual([expect.stringContaining("HTTP 500"), told]);
    pending = failures;
    expect(await texts({})).toEqual(["5", told]);
    await client.close();
  });

  it("is told by a stop or a start that finds it untold", async () => {
    const ended = { name: "dev", processFailures: failures };
    const images = {
      list: async () => [row],
      stop: async () => ({ ...ended, killed: [1] }),
      start: async () => ({ ...ended, pids: [1], endpoint: row.endpoint!, display: "headless", seconds: 1 }),
      used: () => undefined,
      callEnded: () => undefined,
      useEnded: () => undefined,
    } as unknown as ImagesApi;
    const server = createPlexusMcpServer({
      images,
      imagesIn: () => images,
      listTools: async () => [],
      listenForToolChanges: async () => undefined,
    } as unknown as Parameters<typeof createPlexusMcpServer>[0]);
    const client = new Client({ name: "test", version: "1" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(left), ("server" in server ? (server as never) : server).connect(right)]);
    const text = async (name: string, args = {}) =>
      ((await client.callTool({ name, arguments: { image: "dev", ...args } })).content as Array<{ text: string }>)[0].text;

    expect(await text("image_stop")).toContain(`\nWarning: ${told}`);
    expect(await text("image_delete", { stop: true })).toContain(`\nWarning: ${told}`);
    expect(await text("image_start")).toContain("\nWarning: In its last run, an error no handler took ended a process of image dev");
    await client.close();
  });

  it("is left to the next call when the host cancelled this one, which is answered nothing", () => {
    const asked: string[] = [];
    const images = { processFailures: (name: string) => (asked.push(name), failures) };
    const answered = { result: { content: [] }, image: "dev" };
    expect(withProcessFailures(images, answered, AbortSignal.abort())).toBe(answered);
    expect(withProcessFailures(images, { result: { content: [] } })).toEqual({ result: { content: [] } });
    expect(asked).toEqual([]);
  });
});
