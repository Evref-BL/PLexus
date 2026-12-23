/**
 * `image_call`: how a host that is not told of the tools that change still
 * uses an image's. Such a host lists the tools once, before any image runs,
 * so an image's own never reach its agent.
 */
import type { JSONRPCMessage, ServerContext, Tool } from "@modelcontextprotocol/server";

/** Calls a tool of a running image, or says which it has and what one takes. */
export const imageCallTool: Tool = {
  name: "image_call",
  title: "Call Image Tool",
  // What the image's tool does is its own: the call can be to one that destroys.
  annotations: { destructiveHint: true },
  description:
    "Call a tool of a running image. This session's tool list does not change when an image starts, so its tools are listed and called here. With image alone, lists the image's tools; with tool too, says what arguments that tool takes; with arguments too, calls it.",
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

/**
 * Whether the host is told when the tools change. Before the 2026-07-28
 * revision every host is. Since then, only one that holds a
 * `subscriptions/listen` stream asking for it, which the SDK does not tell a
 * server of: this reads it in the messages the transport receives.
 */
export class ToolChangeSubscriptions {
  private readonly open = new Set<string | number>();

  /** Takes note of a message the host sent. */
  received(message: JSONRPCMessage): void {
    if (!("method" in message)) {
      return;
    }
    if (message.method === "subscriptions/listen" && "id" in message) {
      const asked = message.params?.notifications as { toolsListChanged?: unknown } | undefined;
      if (asked?.toolsListChanged === true) {
        this.open.add(message.id);
      }
    } else if (message.method === "notifications/cancelled") {
      this.open.delete(message.params?.requestId as string | number);
    }
  }

  /** Whether the host that sent the request is told. */
  reach(ctx: ServerContext): boolean {
    return ctx.mcpReq.envelope === undefined || this.open.size > 0;
  }
}
