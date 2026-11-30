import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { download } from "../../src/launcher/download.js";
import { tempHome } from "../support/fakeLauncher.js";

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

/** A server answering `/file` with a body, `/moved` with a redirect to it, and anything else with 404. */
async function serve(options: { stall?: boolean } = {}): Promise<string> {
  const server = http.createServer((request, response) => {
    if (request.url === "/moved") {
      response.writeHead(302, { location: "/file" });
      response.end();
    } else if (request.url === "/file") {
      response.writeHead(200, { "content-length": "10" });
      response.write("12345");
      if (!options.stall) {
        response.end("67890");
      }
    } else {
      response.writeHead(404, "Not Found");
      response.end();
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("a download", () => {
  it("follows a redirect and writes the file whole", async () => {
    const base = await serve();
    const file = path.join(tempHome(), "deep", "file.zip");

    await download(`${base}/moved`, file);

    expect(fs.readFileSync(file, "utf8")).toBe("1234567890");
    expect(fs.readdirSync(path.dirname(file))).toEqual(["file.zip"]);
  });

  it("says what the server answered, and leaves nothing", async () => {
    const base = await serve();
    const file = path.join(tempHome(), "file.zip");

    await expect(download(`${base}/gone`, file)).rejects.toThrow(
      `Could not download ${base}/gone: it answered 404 Not Found`,
    );
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  it("gives up after its time, and leaves nothing", async () => {
    const base = await serve({ stall: true });
    const file = path.join(tempHome(), "file.zip");

    await expect(download(`${base}/file`, file, 200)).rejects.toThrow(
      `Could not download ${base}/file: it took too long`,
    );
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  it("says when the host cannot be reached", async () => {
    const file = path.join(tempHome(), "file.zip");

    await expect(download("http://127.0.0.1:1/file", file)).rejects.toThrow(
      "Could not download http://127.0.0.1:1/file: fetch failed",
    );
  });
});
