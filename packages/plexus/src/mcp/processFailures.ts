import type { CallToolResult } from "@modelcontextprotocol/server";
import type { ToolAnswer } from "../answers/index.js";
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

/** The answer of a stop or a start, which `earlier` says, with the failed processes that it found untold. */
export function tellingFailures(
  answer: ToolAnswer,
  { name, processFailures }: { name: string; processFailures?: ProcessFailures },
  earlier = false,
): ToolAnswer {
  return processFailures === undefined
    ? answer
    : { ...answer, warnings: [...answer.warnings, processFailuresText(name, processFailures, earlier)] };
}
