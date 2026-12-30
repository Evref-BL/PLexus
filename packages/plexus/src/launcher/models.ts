/**
 * What PLexus's launcher answers: the images of the store, the processes that
 * run them, the template catalog, and what a create or a start did.
 */

/**
 * What an operation did. `diagnostic` says why it failed, whenever `ok` is
 * false and only then.
 */
export interface LauncherResult<T = undefined> {
  ok: boolean;
  data?: T;
  diagnostic?: string;
}

/** An image of the store, as its files describe it. */
export interface ImageRecord {
  name: string;
  /**
   * The Pharo version as Pharo says it, `13.0`: read from meta-inf.ston's
   * `#pharoVersion`, else `D/pharo.version`, which writes `130`, else the name
   * of D's sources file, `Pharo13.0-64bit-….sources`.
   */
  pharoVersion?: string;
  /** meta-inf.ston's `#architecture`, else the image header's format. */
  architecture?: "64" | "32";
  /** meta-inf.ston's `#originTemplate`. */
  template?: { name: string; url?: string };
  /** The VM of meta-inf.ston's first launch configuration. */
  vmId?: string;
}

/** A VM running an image of the store. */
export interface LauncherProcess {
  pid: number;
  commandLine: string;
  /** `<store>/D/D.image`, as the store spells it. */
  imagePath: string;
}

/** A template of the catalog. */
export interface CatalogTemplate {
  name: string;
  url: string;
}

/** A group of the catalog: a template category. */
export interface CatalogGroup {
  name: string;
  templates: CatalogTemplate[];
}

/** The template catalog, as its sources list describes it. */
export interface Catalog {
  groups: CatalogGroup[];
}

/**
 * What a start ran: the VM, whether the start installed it, and either the
 * pid and log files of a detached start or the output of one that waited.
 */
export interface LaunchReport {
  vmId: string;
  /** The VM's slot: its directory among the VMs. */
  vmDirectory: string;
  /** Whether this start installed the VM first. */
  vmUpdated: boolean;
  pid?: number;
  logs?: { stdout: string; stderr: string };
  output?: { stdout: string; stderr: string };
  /** The code the VM of a start that waited exited with, when it was not 0. */
  exitCode?: number;
  /** Whether the VM of a start that waited was stopped because it had not reached its script (see `reach`). */
  neverReached?: true;
}

export interface StartImageResult extends LauncherResult {
  launch?: LaunchReport;
}

export interface CreateImageInput {
  image: string;
  template: string;
  category: string;
}

export interface StartImageInput {
  image: string;
  script?: string;
  detached: boolean;
  displayMode: "headless" | "interactive";
  /** How long installing the image's VM may take, when its slot is empty. */
  timeoutMs?: number;
  /** The file the script writes first, and how long the VM of a start that waits may run without it. */
  reach?: { file: string; withinMs: number };
}
