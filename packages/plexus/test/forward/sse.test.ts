import { describe, expect, it, vi } from "vitest";
import { eventStreamReader } from "../../src/forward/sse.js";

/** The data of each event the chunks carry, read in that order. */
function eventsOf(...chunks: string[]): string[] {
  const events: string[] = [];
  const read = eventStreamReader((data) => events.push(data));
  chunks.forEach(read);
  return events;
}

describe("reading an event stream", () => {
  it("gives the data of each event, its lines joined, whatever ends them", () => {
    expect(eventsOf("data: a\n", "data:b\n\n", ": comment\n\n", "event: x\rdata: c\r\r", "data: d\r\n\r\n")).toEqual([
      "a\nb",
      "c",
      "d",
    ]);
  });

  it("takes a CR ending a chunk and an LF opening the next for one line end", () => {
    expect(eventsOf("data: a\r", "\ndata: b\r", "\n\r", "\n")).toEqual(["a\nb"]);
    expect(eventsOf("data: a\r", "\r")).toEqual(["a"]);
  });

  it("reads each chunk once, however many make an event", () => {
    const body = `data: ${"x".repeat(4 * 1024 * 1024)}\n\n`;
    const replace = String.prototype.replace;
    let read = 0;
    const counting = vi.spyOn(String.prototype, "replace").mockImplementation(function (this: string, ...args: unknown[]) {
      read += this.length;
      return (replace as (...given: unknown[]) => string).apply(this, args);
    });
    let events: string[];
    try {
      const chunks: string[] = [];
      for (let start = 0; start < body.length; start += 16 * 1024) {
        chunks.push(body.slice(start, start + 16 * 1024));
      }
      events = eventsOf(...chunks);
    } finally {
      counting.mockRestore();
    }

    expect(events.map((each) => each.length)).toEqual([4 * 1024 * 1024]);
    expect(read).toBeLessThanOrEqual(body.length);
  });
});
