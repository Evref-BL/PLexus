import path from "node:path";
import { profileRoot, storeRoot } from "../home.js";

/**
 * Where a home keeps what its images share: the VMs, the template catalog,
 * and the logs of detached starts. The directories are those Pharo Launcher's
 * profile used, so a home it filled keeps its VMs.
 */
export interface Profile {
  imagesDir: string;
  vmsDir: string;
  templatesDir: string;
  logsDir: string;
}

export function homeProfile(home: string): Profile {
  const root = profileRoot(home);
  return {
    imagesDir: storeRoot(home),
    vmsDir: path.join(root, "vms"),
    templatesDir: path.join(root, "templates"),
    logsDir: path.join(root, "logs"),
  };
}

/** Where the home keeps the catalog's sources list. */
export function homeTemplateSources(home: string): string {
  return path.join(homeProfile(home).templatesDir, "sources.list");
}
