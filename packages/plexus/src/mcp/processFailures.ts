import type { CallToolResult } from "@modelcontextprotocol/server";
import { processFailuresText, type ProcessFailures } from "../images/processFailures.js";

/**
 * The answer of a forwarded call, with the processes of its image that failed
 * since the last call told after it. A call the host cancelled is answered
 * nothing, and leaves them to the next one.
 */
export function withProcessFailures<A extends { result: CallToolResult; image?: string }>(
  images: { processFailures?: (name: string) => ProcessFailures | undefined },
  answered: A,
  signal?: AbortSignal,
): A {
  const { image, result } = answered;
  const failed = image === undefined || signal?.aborted ? undefined : images.processFailures?.(image);
  if (image === undefined || failed === undefined) {
    return answered;
  }
  return { ...answered, result: { ...result, content: [...result.content, { type: "text", text: processFailuresText(image, failed) }] } };
}
