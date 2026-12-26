import { isSpecType, type Tool } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { defaultPharoMcpVersion } from "../../src/config/pharoMcpVersion.js";
import { pharoMcpTools } from "../../src/config/pharoMcpTools.js";
import { imageTools } from "../../src/mcp/server.js";
import { releaseToolsFor, type ReleaseTools } from "../../src/mcp/releaseTools.js";

describe("the tools of the pinned MCP release", () => {
  it("are those of the release that is pinned", () => {
    expect(pharoMcpTools.version, "run npm run update:tool-list").toBe(defaultPharoMcpVersion);
    expect(pharoMcpTools.hosts).not.toEqual([]);
    expect(pharoMcpTools.tools).not.toEqual([]);
  });

  it("are tools as MCP defines them, each with a name of its own", () => {
    expect(pharoMcpTools.tools.filter((tool) => !isSpecType.Tool(tool))).toEqual([]);
    const names = [...imageTools, ...pharoMcpTools.tools].map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("are for a host that searches its tools, from its first release that does", () => {
    const tools: Tool[] = [{ name: "save", inputSchema: { type: "object" } }];
    const release: ReleaseTools = { version: "1.0.0", hosts: [{ name: "always" }, { name: "since", from: "0.142.2" }], tools };
    const searches = (name: string, version: string) => releaseToolsFor(release, { name, version }) === tools;
    for (const version of ["0.142.2", "0.142.10", "0.155.0", "1.0.0", "0.143.0-alpha.1"]) {
      expect(searches("since", version), version).toBe(true);
    }
    for (const version of ["0.142.1", "0.99.9", "0", "unknown", ""]) {
      expect(searches("since", version), version).toBe(false);
    }
    expect(searches("always", "unknown")).toBe(true);
    expect(searches("another", "1.0.0")).toBe(false);
    expect(releaseToolsFor(release, undefined)).toEqual([]);
  });
});
