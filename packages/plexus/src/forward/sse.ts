/**
 * Reading a `text/event-stream`, as an MCP server answers a POST with one, or
 * a `subscriptions/listen` stream: the data of each event, its lines joined,
 * as the events come.
 */

/**
 * Takes the stream's text as it comes, and calls `onData` with the data of
 * each event that has some. Each chunk is read once: an event as large as a
 * response takes time in proportion to its size, whatever the chunks.
 */
export function eventStreamReader(onData: (data: string) => void): (chunk: string) => void {
  // What came of the line not ended yet, and the data lines of the event.
  let line: string[] = [];
  let data: string[] = [];
  // A chunk that ended with a CR ended a line, and an LF opening the next
  // one is the rest of that CRLF.
  let afterCr = false;
  const lineEnded = (text: string) => {
    if (text === "") {
      if (data.length > 0) {
        onData(data.join("\n"));
      }
      data = [];
    } else if (text.startsWith("data:")) {
      data.push(text.slice(text.startsWith("data: ") ? 6 : 5));
    }
  };
  return (chunk) => {
    const text = (afterCr && chunk.startsWith("\n") ? chunk.slice(1) : chunk).replace(/\r\n?/g, "\n");
    afterCr = chunk.endsWith("\r");
    let start = 0;
    let end: number;
    while ((end = text.indexOf("\n", start)) >= 0) {
      line.push(text.slice(start, end));
      lineEnded(line.length === 1 ? line[0] : line.join(""));
      line = [];
      start = end + 1;
    }
    if (start < text.length) {
      line.push(text.slice(start));
    }
  };
}
