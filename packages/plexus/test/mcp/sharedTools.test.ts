import type { Tool } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { texts } from "../../src/answers/index.js";
import { definedDifferently, sharedTool } from "../../src/mcp/sharedTools.js";

const sync = (inputSchema: object, more: Partial<Tool> = {}): Tool => ({
  name: "sync",
  description: "Sync a package.",
  inputSchema: { type: "object", ...inputSchema } as Tool["inputSchema"],
  ...more,
});

describe("a tool several images list", () => {
  it("is as they define it when they define it alike", () => {
    const tool = sync({ properties: { name: { type: "string" } }, required: ["name"] }, { annotations: { readOnlyHint: true } });
    expect(definedDifferently([tool, structuredClone(tool)])).toBe(false);
    expect(sharedTool([tool, structuredClone(tool)])).toBe(tool);
  });

  it("takes what any takes, and requires what all require", () => {
    const named = sync({
      properties: { name: { type: "string", description: "The old name." }, depth: { type: "integer" }, oldName: { type: "string" } },
      required: ["name", "oldName"],
      additionalProperties: false,
    });
    const renamed = sync({
      properties: { name: { type: "string", description: "The new name." }, depth: { type: "string" }, newName: { type: "string" } },
      required: ["newName", "name"],
      additionalProperties: false,
    });
    const shared = sharedTool([named, renamed]);
    expect(shared.description).toBe(`${texts.definedDifferently()} Sync a package.`);
    expect(shared.inputSchema).toEqual({
      type: "object",
      properties: {
        name: { type: "string", description: "The old name." },
        depth: { anyOf: [{ type: "integer" }, { type: "string" }] },
        oldName: { type: "string" },
        newName: { type: "string" },
      },
      required: ["name"],
      additionalProperties: false,
    });
    // One that takes any other argument leaves them all open.
    expect(sharedTool([named, sync({})]).inputSchema).not.toHaveProperty("additionalProperties");
  });

  it("says nothing of its arguments when a schema holds more than arguments", () => {
    const either = sync({ properties: { a: {}, b: {} }, oneOf: [{ required: ["a"] }, { required: ["b"] }] });
    expect(sharedTool([sync({ required: ["a"], properties: { a: {} } }), either]).inputSchema).toEqual({ type: "object" });
  });

  it("is only as safe as the least safe, and promises an answer's form only when all do", () => {
    const outputSchema = { type: "object" as const, properties: { count: { type: "integer" } } };
    const reads = sync({}, { annotations: { readOnlyHint: true, openWorldHint: false }, outputSchema });
    const deletes = sync({}, { annotations: { destructiveHint: true, openWorldHint: false }, outputSchema });
    const shared = sharedTool([reads, deletes]);
    expect(shared.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
    expect(shared.outputSchema).toEqual(outputSchema);

    // Nothing said is the protocol's default.
    const silent = sharedTool([reads, sync({})]);
    expect(silent.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    expect(silent).not.toHaveProperty("outputSchema");
  });
});
