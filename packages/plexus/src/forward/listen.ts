/**
 * Listening: one `subscriptions/listen` stream to an image, for what its
 * tool list does.
 */
import http from "node:http";
import { plexusVersion } from "../version.js";
import { type ClientIdentity, bareHost, jsonRpcMessage, modernHeaders, withProtocolMeta } from "./jsonRpc.js";

/** An open stream: `closed` settles once it ends, however it ends, and `close` ends it. */
export interface Listening {
  closed: Promise<void>;
  close(): void;
}

/**
 * Opens a stream to the image at `url` asking only for
 * `notifications/tools/list_changed`, and calls `toolsChanged` for each it
 * sends, until the image closes it, refuses it, or stops. The request names
 * the `client` as a forwarded request does. The stream keeps no process
 * alive, and is no span: it lasts as long as the image.
 */
export function listenForToolChanges(
  url: string,
  toolsChanged: () => void,
  options: { client?: ClientIdentity } = {},
): Listening {
  const target = new URL(url);
  const params = { notifications: { toolsListChanged: true } };
  const client = options.client ?? { name: "plexus", version: plexusVersion };
  const body = JSON.stringify(jsonRpcMessage("subscriptions/listen", withProtocolMeta(params, client), `plexus-listen-${Date.now()}`));
  let ended: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => (ended = resolve));
  if (target.protocol !== "http:") {
    ended();
    return { closed, close: () => undefined };
  }
  const outgoing = http.request(
    {
      hostname: bareHost(target),
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: "POST",
      // A connection of its own, which nothing pools: unreferenced, it must
      // not take a forwarded request's socket with it.
      agent: false,
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        ...modernHeaders("subscriptions/listen", params),
      },
    },
    (response) => {
      const type = String(response.headers["content-type"] ?? "");
      if (response.statusCode !== 200 || !type.includes("text/event-stream")) {
        response.resume();
        outgoing.destroy();
        return;
      }
      response.setEncoding("utf8");
      let pending = "";
      response.on("data", (chunk: string) => {
        pending += chunk.replace(/\r\n?/g, "\n");
        let end: number;
        while ((end = pending.indexOf("\n\n")) >= 0) {
          const event = pending.slice(0, end);
          pending = pending.slice(end + 2);
          if (isToolListChange(event)) {
            toolsChanged();
          }
        }
      });
      response.on("error", () => outgoing.destroy());
    },
  );
  outgoing.on("socket", (socket) => socket.unref());
  outgoing.on("error", () => undefined);
  outgoing.on("close", () => ended());
  outgoing.end(body);
  return { closed, close: () => outgoing.destroy() };
}

/** Whether an event's data is the notification that the image's tools changed. */
function isToolListChange(event: string): boolean {
  const data = event
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
  if (data === "") {
    return false;
  }
  try {
    return (JSON.parse(data) as { method?: unknown }).method === "notifications/tools/list_changed";
  } catch {
    return false;
  }
}
