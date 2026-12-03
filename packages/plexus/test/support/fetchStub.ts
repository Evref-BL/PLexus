import { afterEach, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Answers every download from `files`, by URL: a body, or a status for a URL
 * that is not there. The URLs asked are in `requested`.
 */
export function stubDownloads(
  files: Record<string, Buffer | string | number>,
  headers: Record<string, Record<string, string>> = {},
): { requested: string[] } {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requested.push(url);
    const answer = files[url];
    if (answer === undefined || typeof answer === "number") {
      return new Response("not here", { status: answer ?? 404, statusText: "Not Found" });
    }
    if (init?.method === "HEAD") {
      return new Response(null, { status: 200, headers: headers[url] ?? {} });
    }
    return new Response(typeof answer === "string" ? answer : new Uint8Array(answer), {
      status: 200,
      headers: headers[url] ?? {},
    });
  });
  return { requested };
}
