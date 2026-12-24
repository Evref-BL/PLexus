/**
 * The tools of the MCP release PLexus pins, listed while no image runs. An
 * agent whose host searches the tools reads their names alone, so listing them
 * all costs it little, and the list then loses none when an image stops, nor in
 * another session. A host that loads every schema is listed none of them.
 *
 * MCP knows by its client's name whether a host searches. The hosts it knows so
 * are written with the tools, as the image answered them, so that a host is
 * never listed here what an image of that release would not list it. One that
 * only a later release knows is listed the tools of the images that run.
 */
import type { Tool } from "@modelcontextprotocol/server";
import type { ClientIdentity } from "../forward/jsonRpc.js";

export interface ReleaseTools {
  /** The MCP release that lists them. */
  version: string;
  /** The hosts that search their tools, each with its first release that does, when not all do. */
  hosts: ReadonlyArray<{ name: string; from?: string }>;
  tools: Tool[];
}

/** The release's tools as they are listed to the host: all when it searches them, else none. */
export function releaseToolsFor(release: ReleaseTools, host: ClientIdentity | undefined): readonly Tool[] {
  const searches = release.hosts.some(
    ({ name, from }) => name === host?.name && (from === undefined || isAtLeast(host.version, from)),
  );
  return searches ? release.tools : [];
}

/** Whether a dotted version is `least` or later; what follows a dash is ignored, as MCP does. */
function isAtLeast(version: string, least: string): boolean {
  const numbers = (text: string) => text.split("-")[0].split(".").map((each) => Number.parseInt(each, 10) || 0);
  const has = numbers(version);
  const needs = numbers(least);
  const differing = needs.findIndex((each, index) => (has[index] ?? 0) !== each);
  return differing === -1 || (has[differing] ?? 0) > needs[differing];
}
