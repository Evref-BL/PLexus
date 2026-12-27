import * as texts from "../answers/texts.js";
import { PlexusError } from "../errors.js";
import type { ImagesContext } from "./context.js";
import { buildingState } from "./claims.js";
import { stillBuilding } from "./create.js";
import { removeDeadLinks } from "./localLinks.js";
import { hostProcesses, vmsOn } from "./processes.js";
import { beingStarted, claimLaunch, launchHolder } from "./start.js";
import { exists, imageFiles, imageIdentity, isImage, noSuchImage, removeDirectory, type ImageFiles } from "./store.js";

/**
 * Remove the image's directory, complete or not, unless a VM runs it, or a
 * create or a start is still working on it, and then the logs of its
 * starts. An image whose create ended before it was done is removed like
 * any other. It holds the image's launch lock from before it looks for a VM
 * until the image is gone, so that no other process starts one meanwhile on
 * the files it removes. Given `identity`, it removes only the image it tells: another
 * made since under the name is not the one asked for.
 */
export async function deleteImage(
  context: ImagesContext,
  name: string,
  identity?: string,
): Promise<{ name: string }> {
  const files = imageFiles(context, name);
  if (!exists(files.dir)) {
    throw noSuchImage(files);
  }
  const notAsked = () => identity !== undefined && imageIdentity(files) !== identity;
  if (notAsked()) {
    throw noSuchImage(files);
  }
  const building = buildingState(context, files);
  if (building.state === "held") {
    throw stillBuilding(files, building.holder);
  }
  // Without its image file, no start takes it.
  const lock = isImage(files) ? claimLaunch(context, files) : undefined;
  try {
    const pids = vmsOn(files.imagePath, await hostProcesses(context)).map((vm) => vm.pid);
    if (pids.length > 0) {
      throw new PlexusError("image-running", texts.deleteRunning(name, pids), { pids });
    }
    // Again: the process list takes a while on a loaded machine.
    if (notAsked()) {
      throw noSuchImage(files);
    }
    if (lock !== undefined && !("release" in lock)) {
      throw beingStarted(files, lock.heldBy);
    }
    // Held for longer than a start waits, it may be another's by now.
    if (lock?.held() === false) {
      throw exists(files.dir) ? beingStarted(files, launchHolder(context, files)) : noSuchImage(files);
    }
    // The lock goes with the directory.
    await removeDirectory(context.home, files.dir);
  } catch (error) {
    if (lock !== undefined && "release" in lock && lock.held()) {
      await lock.release();
    }
    throw error;
  }
  removeDeadLinks(context.home);
  await deleteLaunchLogs(context, files);
  return { name };
}

// The image is gone whatever happens to its logs: a launcher that cannot be
// opened leaves them to the sweep of the next start.
async function deleteLaunchLogs(context: ImagesContext, files: ImageFiles): Promise<void> {
  try {
    await context.launcher().deleteLaunchLogs({ image: files.diskName });
  } catch {
    // Left for the launcher's next start.
  }
}
