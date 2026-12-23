import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// TypeScript 7 has no compiler API to parse with; rolldown, which vite builds
// on, parses TypeScript into an ESTree.
import { parseAst } from "rolldown/parseAst";
import { describe, expect, it } from "vitest";
import { imageCallTool } from "../../src/mcp/imageCall.js";
import { imageTools } from "../../src/mcp/server.js";

const sources = path.join(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))), "src");

/** Every piece of text a file writes: its string literals and the text of its templates. */
function stringsOf(file: string): string[] {
  const found: string[] = [];
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== "object") {
      return;
    }
    const { type, value } = node as { type?: unknown; value?: unknown };
    if (type === "Literal" && typeof value === "string") {
      found.push(value);
    } else if (type === "TemplateElement") {
      const { cooked, raw } = value as { cooked: string | null; raw: string };
      found.push(cooked ?? raw);
    }
    Object.values(node).forEach(visit);
  };
  visit(parseAst(fs.readFileSync(file, "utf8"), { lang: "ts" }, file));
  return found;
}

describe("the tools the texts name", () => {
  it("are the image tools the server serves", () => {
    const served = new Set([...imageTools, imageCallTool].map((tool) => tool.name));
    const named = new Map<string, string>();
    for (const directory of ["images", "answers", "mcp"]) {
      for (const entry of fs.readdirSync(path.join(sources, directory))) {
        if (!entry.endsWith(".ts")) {
          continue;
        }
        const file = path.join(sources, directory, entry);
        for (const text of stringsOf(file)) {
          for (const [tool] of text.matchAll(/image_[a-z]+/g)) {
            named.set(tool, path.relative(sources, file));
          }
        }
      }
    }

    expect(named.size).toBeGreaterThan(0);
    expect([...named].filter(([tool]) => !served.has(tool))).toEqual([]);
  });
});
