/**
 * The endpoint handoff format: `plexus/endpoint.properties`, written by an
 * image's VM once its MCP server has bound a port.
 *
 * Strict on purpose: a port of `08080` or `8080abc` is refused rather than
 * read as something, because forwarding to a guess sends tool calls to
 * whatever else holds that port.
 */
import { parseProperties } from "../properties.js";

export interface EndpointHandoff {
  transport: "http";
  host: string;
  port: number;
  path: string;
  /**
   * The process that bound the port, when the image could tell. A port
   * outlives the process that bound it, so this is what separates an endpoint
   * from the memory of one. Images that cannot tell their own pid write no
   * pid line, and a reader without one has only the port to go on.
   */
  pid?: number;
}

/**
 * What an endpoint file says: where the image answers, and every property it
 * wrote, such as what its start says of telemetry. Throws why it cannot be
 * read.
 */
export function readEndpointHandoff(source: string): { handoff: EndpointHandoff; properties: Record<string, string> } {
  const properties = parseProperties(source, (line) => {
    throw new Error(`Invalid endpoint handoff line: ${line}`);
  });
  return { handoff: validatedEndpoint(properties), properties };
}

function pidProperty(value: string | undefined): { pid?: number } {
  if (value === undefined) {
    return {};
  }

  const pid = Number.parseInt(value, 10);
  if (!Number.isInteger(pid) || String(pid) !== value || pid < 1) {
    throw new Error(`MCP endpoint pid must be a positive integer, got ${value}`);
  }

  return { pid };
}

function validatedEndpoint(
  properties: Record<string, string>,
): EndpointHandoff {
  const transport = properties.transport;
  if (transport !== "http") {
    throw new Error(
      `MCP endpoint transport must be http, got ${transport || "<missing>"}`,
    );
  }

  const host = properties.host;
  if (!host) {
    throw new Error("MCP endpoint host is missing");
  }

  const port = Number.parseInt(properties.port ?? "", 10);
  if (
    !Number.isInteger(port) ||
    String(port) !== properties.port ||
    port < 1 ||
    port > 65_535
  ) {
    throw new Error(
      `MCP endpoint port must be an integer between 1 and 65535, got ${properties.port ?? "<missing>"}`,
    );
  }

  const path = properties.path;
  if (!path || !path.startsWith("/")) {
    throw new Error("MCP endpoint path must start with /");
  }

  return { transport, host, port, path, ...pidProperty(properties.pid) };
}
