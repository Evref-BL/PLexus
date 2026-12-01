import { describe, expect, it } from "vitest";
import { plexusErrorCodes, refusalCodes } from "../../src/index.js";

describe("the refusal codes", () => {
  it("list the library's codes, then the server's own refusals of where a call goes, once each", () => {
    expect(refusalCodes.slice(0, plexusErrorCodes.length)).toEqual([...plexusErrorCodes]);
    expect(refusalCodes.slice(plexusErrorCodes.length)).toEqual(["no-image-running", "several-images", "none-takes-calls"]);
    expect(new Set(refusalCodes).size).toBe(refusalCodes.length);
  });

  it("are codes the spans keep as they are, never the conventions' fallback", () => {
    expect(refusalCodes.filter((code) => !/^[a-z]+(?:-[a-z]+)*$/.test(code))).toEqual([]);
    expect(refusalCodes).not.toContain("_OTHER");
  });
});
