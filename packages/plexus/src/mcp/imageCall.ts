/**
 * `image_call`: how a host that is not told of the tools that change still
 * uses an image's. Such a host lists the tools once, before any image runs,
 * so an image's own never reach its agent.
 */
import { SUBSCRIPTION_ID_META_KEY, type JSONRPCMessage, type ServerContext, type Tool } from "@modelcontextprotocol/server";

const howToCall =
  "With image alone, lists the image's tools; with tool too, says what arguments that tool takes; with arguments too, calls it.";

/** Calls a tool of a running image, or says which it has and what one takes. */
export const imageCallTool: Tool = {
  name: "image_call",
  title: "Call Image Tool",
  // What the image's tool does is its own: the call can be to one that destroys.
  annotations: { destructiveHint: true },
  description: `Call a tool of a running image. This session's tool list does not change when an image starts, so its tools are listed and called here. ${howToCall}`,
  inputSchema: {
    type: "object",
    properties: {
      image: { type: "string", description: "The image's name." },
      tool: { type: "string", description: "The image's tool, as image_call with image alone lists it." },
      arguments: { type: "object", description: "The tool's arguments; {} calls one that needs none." },
    },
    required: ["image"],
    additionalProperties: false,
  },
};

/** The same, for a host that is listed the pinned release's tools, which an image may not have, or have others. */
export const imageCallBesideReleaseTools: Tool = {
  ...imageCallTool,
  description: `Call a tool of a running image that this session does not list, or that the image defines otherwise: this session's tool list does not change when an image starts. ${howToCall}`,
};

/** The same, for a host listed the images' tools, while the images define one differently. */
export const imageCallBesideTools: Tool = {
  ...imageCallTool,
  description: `Call a tool of a running image. The running images define some tools differently, so what a tool of one image does and takes is said here. ${howToCall}`,
};

/**
 * Whether the host is told when the tools change. Before the 2026-07-28
 * revision every host is. Since then, only one that holds a
 * `subscriptions/listen` stream for it, which the SDK does not tell a server
 * of: this reads it in the messages the transport carries. A stream is open
 * from the server's acknowledgement on, since the SDK may refuse one.
 */
export class ToolChangeSubscriptions {
  private readonly asked = new Set<unknown>();
  private readonly open = new Set<unknown>();

  /** Takes note of a message the host sent. */
  received(message: JSONRPCMessage): void {
    if (!("method" in message)) {
      return;
    }
    if (message.method === "subscriptions/listen" && "id" in message) {
      this.asked.add(message.id);
    } else if (message.method === "notifications/cancelled") {
      // It may come before the stream it cancels is acknowledged.
      this.asked.delete(message.params?.requestId);
      this.open.delete(message.params?.requestId);
    }
  }

  /** Takes note of a message sent to the host. */
  sent(message: JSONRPCMessage): void {
    if (!("method" in message)) {
      this.asked.delete(message.id);
      return;
    }
    if (message.method !== "notifications/subscriptions/acknowledged") {
      return;
    }
    const id = message.params?._meta?.[SUBSCRIPTION_ID_META_KEY];
    const honored = message.params?.notifications as { toolsListChanged?: unknown } | undefined;
    if (this.asked.delete(id) && honored?.toolsListChanged === true) {
      this.open.add(id);
    }
  }

  /** Whether the host that sent the request is told. */
  reach(ctx: ServerContext): boolean {
    return ctx.mcpReq.envelope === undefined || this.open.size > 0;
  }
}
