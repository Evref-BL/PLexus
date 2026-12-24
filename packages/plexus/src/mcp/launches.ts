/**
 * What `plexus mcp` launched, and its end: a disposable image serves one
 * check of the session that started it, and goes with the server.
 */
import { PlexusError } from "../errors.js";
import * as texts from "../answers/texts.js";
import type { KillGrace } from "../launcher/kill.js";
import type { LaunchedVm, StartOptions, StartResult, StopOptions, StopResult } from "../types.js";

/** What the launches ask of the images a session serves. */
interface LaunchingImages {
  start(name: string, options?: StartOptions): Promise<StartResult>;
  stop(name: string, options?: StopOptions): Promise<StopResult>;
}

/** One start this server made, from before its VM is launched. */
interface Launch {
  images: LaunchingImages;
  image: string;
  vm?: LaunchedVm;
  /** The starts, stops and deletes of the image under way, which hold it. */
  readonly holding: Set<Promise<unknown>>;
}

/**
 * The starts a server made, for every session it serves. Two sessions may
 * name an image alike, and another server may have replaced an image or
 * started it again: what the close ends is the VM each start launched, by its
 * pid, and never what a name finds then.
 */
export class Launches {
  private readonly launches = new Set<Launch>();
  private readonly creating = new Set<Promise<unknown>>();
  private closing = false;

  /** Whether the server closes: nothing is launched any more. */
  get closed(): boolean {
    return this.closing;
  }

  /** Starts the image, and ends its VM at once should the server have closed meanwhile. */
  async start(images: LaunchingImages, image: string, options: StartOptions = {}): Promise<StartResult> {
    if (this.closing) {
      throw new PlexusError("start-failed", texts.serverClosing(image));
    }
    const launch: Launch = { images, image, holding: new Set() };
    this.launches.add(launch);
    try {
      return await hold(
        launch.holding,
        images.start(image, {
          ...options,
          givenUp: () => this.closing,
          onLaunch: (vm) => {
            launch.vm = vm;
            if (this.closing) {
              // No one is left to use it. The start fails here, and lets go
              // of the image, rather than look for a VM that has gone.
              vm.killNow();
              throw new PlexusError("start-failed", texts.serverClosing(image));
            }
          },
        }),
      );
    } finally {
      // An image that is kept is no matter of the close's, once it is known.
      if (launch.vm?.disposable !== true) {
        this.launches.delete(launch);
      }
    }
  }

  /** Has the close wait for a stop or a delete of an image, which may be one it is to end. */
  ending<T>(images: LaunchingImages, image: string, work: Promise<T>): Promise<T> {
    const name = image.toLowerCase();
    return [...this.launches]
      .filter((each) => each.images === images && each.image.toLowerCase() === name)
      .reduce((ended, each) => hold(each.holding, ended), work);
  }

  /** Has the close wait for the create of a disposable image, which deletes it if it comes too late. */
  createsDisposable<T>(work: Promise<T>): Promise<T> {
    return hold(this.creating, work);
  }

  /**
   * Ends every VM launched on a disposable image, with what it started, and
   * deletes the image, but for one whose VM had ended on its own. The VMs are
   * told to stop before anything is waited for. A create, or a start that
   * launched nothing yet, is waited for `waitMs` at most.
   */
  async close(grace: Partial<KillGrace>, waitMs: number): Promise<void> {
    this.closing = true;
    await Promise.all([
      settledWithin(Promise.allSettled(this.creating), waitMs),
      ...[...this.launches].map((launch) => endLaunch(launch, grace, waitMs)),
    ]);
  }

  /** Kills outright, before it returns, what is left of the VMs the close ends. */
  killNow(): void {
    for (const { vm } of this.launches) {
      if (vm?.disposable === true) {
        vm.killNow();
      }
    }
  }
}

async function endLaunch(launch: Launch, grace: Partial<KillGrace>, waitMs: number): Promise<void> {
  const { images, image, holding } = launch;
  if (launch.vm?.disposable === false) {
    return;
  }
  if (holding.size > 0) {
    const letGo = Promise.allSettled(holding);
    if (launch.vm === undefined) {
      // It may be installing its VM, which takes minutes.
      await settledWithin(letGo, waitMs);
    } else {
      // Its VM gone, a start fails and a stop goes on, within a look at the process list.
      await launch.vm.end(grace).catch(() => undefined);
      await letGo;
    }
  } else if (launch.vm?.runs() !== true) {
    await launch.vm?.end(grace).catch(() => undefined);
    return;
  }
  // Read again: a start under way may have launched its VM meanwhile.
  const vm: LaunchedVm | undefined = launch.vm;
  if (vm?.disposable === true) {
    // Deleted already, replaced or started again by another: left as it is.
    await images.stop(image, { launched: vm, kill: grace }).catch(() => undefined);
  }
}

function hold<T>(set: Set<Promise<unknown>>, work: Promise<T>): Promise<T> {
  set.add(work);
  return work.finally(() => set.delete(work));
}

/** Waits for the work to settle, `boundMs` at most. */
export async function settledWithin(work: Promise<unknown>, boundMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    work.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, boundMs);
    }),
  ]);
  clearTimeout(timer);
}
