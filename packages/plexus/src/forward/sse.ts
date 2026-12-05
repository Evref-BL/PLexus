/**
 * Reading a `text/event-stream`, as an MCP server answers a POST with one, or
 * a `subscriptions/listen` stream: the data of each event, its lines joined,
 * as the events come.
 */

/** Takes the stream's text as it comes, and calls `onData` with the data of each event that has some. */
export function eventStreamReader(onData: (data: string) => void): (chunk: string) => void {
  let pending = "";
  return (chunk) => {
    pending += chunk;
    // A CR at the end of a chunk may be the first half of a CRLF.
    const complete = pending.endsWith("\r") ? pending.length - 1 : pending.length;
    let text = pending.slice(0, complete).replace(/\r\n?/g, "\n");
    pending = pending.slice(complete);
    let end: number;
    while ((end = text.indexOf("\n\n")) >= 0) {
      const data = eventData(text.slice(0, end));
      text = text.slice(end + 2);
      if (data !== undefined) {
        onData(data);
      }
    }
    pending = text + pending;
  };
}

/** The data an event's `data:` lines carry, joined by newlines, or nothing for an event with none. */
function eventData(event: string): string | undefined {
  const lines = event
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""));
  return lines.length === 0 ? undefined : lines.join("\n");
}
