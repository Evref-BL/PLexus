#!/usr/bin/env node
/**
 * An MCP server over stdio, without PLexus or any dependency, whose tools come
 * and go. It shows what a host tells its agent when they do. Its own three
 * tools always stay:
 *
 * - `box_open`, with `count`, adds the tools `item_1` to `item_<count>`;
 * - `box_close`, with `left`, leaves the first `left` of them, or none;
 * - `box_list` says whether the box is open.
 *
 * Each change is told with `notifications/tools/list_changed`. In Claude Code:
 *
 *   claude --strict-mcp-config --mcp-config \
 *     '{"mcpServers":{"box":{"command":"node","args":["scripts/tools-come-and-go.mjs"]}}}'
 *
 * Ask it to open the box with 31 items, then to close it, then to open it
 * again. Its transcript has what the agent was told, as `deferred_tools_delta`.
 */
import readline from "node:readline";

let open = 0;

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const text = (said, isError = false) => ({ content: [{ type: "text", text: said }], isError });
const tool = (name, description, argument) => ({
  name,
  description,
  inputSchema: { type: "object", properties: argument === undefined ? {} : { [argument]: { type: "number" } } },
});

function tools() {
  return [
    tool("box_open", "Open the box: its items are then listed here as tools.", "count"),
    tool("box_close", "Close the box.", "left"),
    tool("box_list", "Say whether the box is open."),
    ...Array.from({ length: open }, (_, index) => tool(`item_${index + 1}`, `Item ${index + 1} of the box.`, "n")),
  ];
}

function call(name, args) {
  if (name === "box_open" || name === "box_close") {
    open = name === "box_open" ? (args.count ?? 3) : (args.left ?? 0);
    send({ method: "notifications/tools/list_changed" });
  }
  if (name.startsWith("box_")) {
    return text(open > 0 ? `The box is open, with ${open} items.` : "The box is closed.");
  }
  return tools().some((each) => each.name === name)
    ? text(`${name} answers.`)
    : text("The box is closed. box_open opens it.", true);
}

const answers = {
  initialize: () => ({
    protocolVersion: "2025-11-25",
    capabilities: { tools: { listChanged: true } },
    serverInfo: { name: "box", version: "1" },
    instructions: "A box. box_open opens it; an open box lists its items here.",
  }),
  ping: () => ({}),
  "tools/list": () => ({ tools: tools() }),
  "tools/call": ({ name, arguments: args = {} }) => call(name, args),
};

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) return;
  const answer = answers[method];
  send(answer === undefined ? { id, error: { code: -32601, message: `No method ${method}` } } : { id, result: answer(params) });
});
