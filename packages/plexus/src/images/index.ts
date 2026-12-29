import { SpanKind } from "@opentelemetry/api";
import { inSpan } from "../telemetry/trace.js";
import type {
  CreateOptions,
  CreateResult,
  DeleteResult,
  Endpoint,
  ImageCall,
  ImageInfo,
  ImageLogs,
  ImagesOptions,
  LogsOptions,
  StartOptions,
  StartResult,
  StopOptions,
  StopResult,
  Template,
} from "../types.js";
import { imagesContext, type ImagesContext } from "./context.js";
import { create } from "./create.js";
import { deleteImage } from "./delete.js";
import { endpointOf } from "./endpoint.js";
import { answeringFromEndpoints, list, type Answering } from "./list.js";
import { callSent, imageEnd, type CallSent, type ImageEnd } from "./end.js";
import { logs } from "./logs.js";
import { takeProcessFailures, type ProcessFailures } from "./processFailures.js";
import { endCall, endUse, recordUse, type CallEnd, type SessionUse } from "./sessions.js";
import { start } from "./start.js";
import { stop } from "./stop.js";
import { commitsOf, imageFiles } from "./store.js";
import { templates } from "./templates.js";

/**
 * Pharo images as directories and processes.
 *
 * An image exists when its directory holds its image file; it runs when a VM
 * runs that file. Every call looks at the store and the host when it is made,
 * so, like `ps`, its answer is as old as the call that gave it.
 *
 * Making, starting, stopping and deleting are each an INTERNAL span,
 * `plexus.image.create`, `.start`, `.stop` and `.delete`, that says how it
 * ended and nothing of the image.
 */
export class Images {
  private readonly context: ImagesContext;

  constructor(options: ImagesOptions = {}) {
    this.context = imagesContext(options);
  }

  templates(): Promise<Template[]> {
    return templates(this.context);
  }

  /** Where each look saw an image answer, and its VM, by image name. */
  private readonly seen = new Map<string, Endpoint>();

  async list(name?: string): Promise<ImageInfo[]> {
    const rows = await list(this.context, name);
    for (const row of rows) {
      if (row.state === "running" && row.endpoint?.pid !== undefined) {
        this.seen.set(row.name, row.endpoint);
      } else {
        this.seen.delete(row.name);
      }
    }
    return rows;
  }

  /**
   * What the images in scope, or the one named, logged from `from` to `to`:
   * the entries of each one's debug log dated then, and what the VM of each
   * of its starts that began before `to` printed after `from`. It reads
   * files, and pings and writes nothing.
   */
  logs(name?: string, options?: LogsOptions): Promise<ImageLogs[]> {
    return logs(this.context, name, options);
  }

  /**
   * The moment a call is sent to the image named, as `imageEnd` takes it.
   *
   * @internal `plexus mcp`'s and the command's, which say why an image
   * stopped before answering.
   */
  callSent(name: string): CallSent {
    return callSent(this.context, name);
  }

  /**
   * What is known of the end of an image that ran when a call was sent, and no
   * longer does: the error it quit on, the crash its VM reported, how its VM
   * ended. Only what was written since the call counts. It reads files, and
   * writes nothing.
   *
   * @internal
   */
  imageEnd(name: string, sent: CallSent): Promise<ImageEnd> {
    return imageEnd(this.context, name, sent);
  }

  /**
   * The processes of the image that failed, and were ended while the image
   * went on, since this was last asked: each is told once.
   *
   * @internal `plexus mcp`'s and the command's, which tell them in the answer
   * of the call that ran, or of the next one.
   */
  processFailures(name: string): ProcessFailures | undefined {
    return takeProcessFailures(this.context, name);
  }

  /**
   * The commits the image has the code of its projects from, as its last
   * start wrote them: one for each repository registered then, those with a
   * clone first. They say what the image holds as long as no other code was
   * loaded, as in one just made from a template.
   *
   * @internal `plexus mcp`'s, which compares the project's checkout with them.
   */
  commits(name: string): string[] {
    return commitsOf(imageFiles(this.context, name));
  }

  /**
   * Where a forwarded call goes, when an earlier look saw the VM that
   * answers for it and that VM still runs: the image named, or, naming
   * none, the only image that answers. Undefined when only `list` can say.
   *
   * @internal `plexus mcp`'s routing, left out of the published types.
   */
  answering(name?: string): Answering | undefined {
    return answeringFromEndpoints(this.context, this.seen, name);
  }

  /**
   * Records that a session this process serves uses the image, and the call
   * it does it by, once for each call.
   *
   * @internal `plexus mcp`'s, which serves one.
   */
  used(name: string, use: SessionUse, call?: ImageCall): void {
    recordUse(this.context, name, use, call);
  }

  /**
   * Records how the call ended.
   *
   * @internal `plexus mcp`'s, which forwards it.
   */
  callEnded(name: string, id: string, call: ImageCall, end: CallEnd): void {
    endCall(this.context, name, id, call, end);
  }

  /**
   * Records that this process serves the session no more.
   *
   * @internal `plexus mcp`'s, as it closes.
   */
  useEnded(name: string, id: string): void {
    endUse(this.context, name, id);
  }

  create(name: string, options: CreateOptions = {}): Promise<CreateResult> {
    return inSpan("plexus.image.create", SpanKind.INTERNAL, {}, async (span) => {
      const { fromBase, ...created } = await create(this.context, name, options);
      span.setAttribute("plexus.image.from_base", fromBase);
      return created;
    });
  }

  start(name: string, options?: StartOptions): Promise<StartResult> {
    return inSpan("plexus.image.start", SpanKind.INTERNAL, {}, () => start(this.context, name, options));
  }

  /** Have the image quit without saving and kill what is left, or, with `save`, have it save itself and quit. */
  stop(name: string, options?: StopOptions): Promise<StopResult> {
    return inSpan("plexus.image.stop", SpanKind.INTERNAL, { "plexus.image.save": options?.save === true }, () =>
      stop(this.context, name, options),
    );
  }

  delete(name: string): Promise<DeleteResult>;
  /**
   * Deletes the image only if it is still the one with this identity.
   *
   * @internal `plexus mcp`'s, as it closes.
   */
  delete(name: string, options: { imageIdentity?: string }): Promise<DeleteResult>;
  delete(name: string, options: { imageIdentity?: string } = {}): Promise<DeleteResult> {
    return inSpan("plexus.image.delete", SpanKind.INTERNAL, {}, () => deleteImage(this.context, name, options.imageIdentity));
  }

  /** Where a call to the image goes, or a refusal saying why none can and what to do. */
  async endpoint(name: string): Promise<Endpoint> {
    return endpointOf((await this.list(name))[0]);
  }
}
