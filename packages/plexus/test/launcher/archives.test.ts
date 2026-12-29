import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { lookAtArchives } from "../../src/launcher/archives.js";

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

/** A server of archives, by path: a status, or the end of a zip; `asked` says what was asked of it. */
async function serve(files: Record<string, number | string | "silent">): Promise<{ base: string; asked: string[] }> {
  const asked: string[] = [];
  const server = http.createServer((request, response) => {
    asked.push([request.method, request.url, request.headers.range].filter(Boolean).join(" "));
    const answer = files[request.url!];
    if (answer === "silent") {
      return;
    }
    response.writeHead(typeof answer === "number" ? answer : 206);
    response.end(typeof answer === "string" && request.method === "GET" ? answer : undefined);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  return { base: `http://localhost:${(server.address() as AddressInfo).port}`, asked };
}

describe("a look at the archives of templates", () => {
  it("says which are not there, asking for headers only when the template says its version", async () => {
    const { base, asked } = await serve({ "/a.zip": 200, "/b.zip": 404, "/c.zip": 410, "/d.zip": 503 });
    const looks = await lookAtArchives(["a", "b", "c", "d"].map((each) => ({ name: `Pharo 14.0 ${each}`, url: `${base}/${each}.zip` })));
    expect(looks).toEqual([{}, { gone: true }, { gone: true }, {}]);
    expect(asked.sort()).toEqual(["HEAD /a.zip", "HEAD /b.zip", "HEAD /c.zip", "HEAD /d.zip"]);
  });

  it("reads the version of the others from the names their archive ends with", async () => {
    const { base, asked } = await serve({
      "/mooc.zip": "PK\u0001\u0002 Course.image PK\u0001\u0002 Pharo8.0-32bit-a153e04.sources PK\u0005\u0006",
      "/music.zip": "Music/Pharo14.0-64bit-e649a7f.sources",
      "/other.zip": "Other.image",
      "/whole.zip": 200,
      "/gone.zip": 404,
    });
    const names = ["mooc", "music", "other", "whole", "gone"];
    expect(await lookAtArchives(names.map((name) => ({ name, url: `${base}/${name}.zip` })))).toEqual([
      { version: "80" },
      { version: "140" },
      {},
      {},
      { gone: true },
    ]);
    expect(asked).toContain("GET /mooc.zip bytes=-65536");
  });

  it("says nothing of an archive whose server does not answer in time or at all, and does not wait longer", async () => {
    const { base } = await serve({ "/slow.zip": "silent", "/gone.zip": 404 });
    const startedAt = Date.now();
    const urls = [`${base}/slow.zip`, `${base}/slow.zip`, "https://localhost:1/refused.zip", `${base}/gone.zip`];
    expect(await lookAtArchives(urls.map((url) => ({ name: "Pharo 14.0", url })), 300)).toEqual([{}, {}, {}, { gone: true }]);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });
});
