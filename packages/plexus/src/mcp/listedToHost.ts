/**
 * What the host was last listed. A host told that its tools changed lists them
 * again and may tell its agent, so it is told only when the list is another.
 */
import { isDeepStrictEqual } from "node:util";
import type { Tool } from "@modelcontextprotocol/server";
import { settledWithin } from "./launches.js";

/** How long a comparison waits for the images' tools: the host is told when it takes longer. */
const compareWaitMs = 2_000;

type Listing = { tools: Tool[] };

export class ListedToHost {
  private last: { listing: Listing; again: () => Promise<Listing> } | undefined;
  // The listings on their way to the host, which may hold what just changed.
  private answering = 0;

  /** Answers a listing the host asks for, and keeps it. */
  async answer(list: () => Promise<Listing>): Promise<Listing> {
    this.answering += 1;
    try {
      const listing = await list();
      this.last = { listing, again: list };
      return listing;
    } finally {
      this.answering -= 1;
    }
  }

  /** Whether the host was listed the tools there are now: not when that is not known. */
  async isCurrent(): Promise<boolean> {
    const last = this.last;
    if (last === undefined || this.answering > 0) {
      return false;
    }
    let now: Listing | undefined;
    await settledWithin(
      last.again().then(
        (listing) => (now = listing),
        () => undefined,
      ),
      compareWaitMs,
    );
    return this.answering === 0 && this.last === last && isDeepStrictEqual(now, last.listing);
  }
}
