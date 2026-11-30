import { describe, expect, it } from "vitest";
import { imageTools } from "../../src/mcp/server.js";

describe("the image tools' annotations", () => {
  it("give each tool a title", () => {
    expect(imageTools.filter((tool) => !tool.title).map((tool) => tool.name)).toEqual([]);
  });

  it("say each tool only reads, or whether it destroys", () => {
    const silent = imageTools.filter(
      (tool) => (tool.annotations?.readOnlyHint === true) === (tool.annotations?.destructiveHint !== undefined),
    );
    expect(silent.map((tool) => tool.name)).toEqual([]);
  });

  it("call destructive the tools that can lose what an image holds", () => {
    const destructive = imageTools.filter((tool) => tool.annotations?.destructiveHint === true);
    expect(destructive.map((tool) => tool.name)).toEqual(["image_stop", "image_delete"]);
  });
});
