import { describe, expect, it } from "vitest";
import { imageCallTool } from "../../src/mcp/imageCall.js";
import { imageTools } from "../../src/mcp/server.js";

const ownTools = [...imageTools, imageCallTool];

describe("the image tools' annotations", () => {
  it("give each tool a title", () => {
    expect(ownTools.filter((tool) => !tool.title).map((tool) => tool.name)).toEqual([]);
  });

  it("say each tool only reads, or whether it destroys", () => {
    const silent = ownTools.filter(
      (tool) => (tool.annotations?.readOnlyHint === true) === (tool.annotations?.destructiveHint !== undefined),
    );
    expect(silent.map((tool) => tool.name)).toEqual([]);
  });

  it("call destructive the tools that can lose what an image holds", () => {
    const destructive = ownTools.filter((tool) => tool.annotations?.destructiveHint === true);
    expect(destructive.map((tool) => tool.name)).toEqual(["image_stop", "image_delete", "image_call"]);
  });
});
