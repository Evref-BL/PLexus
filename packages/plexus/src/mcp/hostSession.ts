/**
 * The session a host serves, as each host says it: the protocol has no word
 * for it.
 */
import { randomUUID } from "node:crypto";
import type { ClientIdentity } from "../forward/jsonRpc.js";
import type { CallEnd, SessionUse } from "../images/sessions.js";
import { isRecord } from "../json.js";
import type { ImageCall } from "../types.js";
import type { ImagesApi } from "./server.js";

/** The id a call's `_meta` gives the session it comes from: Codex's way. */
export function calledSessionId(meta: unknown): string | undefined {
  const said = isRecord(meta) ? meta : {};
  const turn = said["x-codex-turn-metadata"];
  return firstId([isRecord(turn) ? turn.session_id : undefined, said.threadId]);
}

/**
 * The id the host gives the session a call comes from, when it gives one:
 *
 * - Codex, in the call's `_meta`;
 * - Claude Code, in the environment it starts the server with. It names the
 *   session the server started in, which `/clear` leaves as it is. A host
 *   started from Claude Code's shell inherits the variable, so it is Claude
 *   Code's alone.
 */
export function hostSessionId(
  host: ClientIdentity | undefined,
  meta: unknown,
  env: NodeJS.ProcessEnv,
): string | undefined {
  return calledSessionId(meta) ?? firstId([host?.name === "claude-code" ? env.CLAUDE_CODE_SESSION_ID : undefined]);
}

function firstId(given: unknown[]): string | undefined {
  return given.map((id) => (typeof id === "string" ? id.trim() : "")).find((id) => id !== "");
}

/** A call of a session, recorded with the images it uses. */
export interface SessionCall {
  used(images: Pick<ImagesApi, "used" | "callEnded" | "useEnded">, image: string, use: SessionUse): void;
  ended(end: CallEnd): void;
}

/**
 * The images the sessions of one server use, recorded with each image: a host
 * that names no session has one for the server's process.
 */
export class SessionUses {
  private readonly unnamed = randomUUID();
  private readonly ends = new Map<string, () => void>();

  constructor(private readonly env: NodeJS.ProcessEnv) {}

  idOf(host: ClientIdentity | undefined, meta: unknown): string {
    return hostSessionId(host, meta, this.env) ?? this.unnamed;
  }

  /**
   * A call as it starts. `used` records each image it uses, with what it did
   * to it, and `ended` how it ended.
   */
  call(tool: string): SessionCall {
    const call: ImageCall = { tool, started: new Date().toISOString(), running: true };
    const ends = new Map<string, (end: CallEnd) => void>();
    return {
      used: (images, image, use) => {
        // A create that starts its image uses it twice, in one call.
        images.used(image, use, ends.has(image) ? undefined : call);
        ends.set(image, (end) => images.callEnded(image, use.id, call, end));
        this.ends.set(`${use.id} ${image}`, () => images.useEnded(image, use.id));
      },
      ended: (end) => ends.forEach((record) => record(end)),
    };
  }

  /** The server closes: its sessions use the images no more. */
  end(): void {
    for (const end of this.ends.values()) {
      end();
    }
    this.ends.clear();
  }
}
