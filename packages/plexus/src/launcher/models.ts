/**
 * What PLexus's launcher answers: the images of the store, the processes that
 * run them, the template catalog, and what a create or a start did.
 */

/**
 * What an operation did. `diagnostic` says why it failed, whenever `ok` is
 * false and only then; `action`, what to do about it, when something can be
 * done.
 */
export interface LauncherResult<T = undefined> {
  ok: boolean;
  data?: T;
  diagnostic?: string;
  action?: string;
}

/** A directory of the store that is not an image, and what it lacks. */
export interface NotAnImage {
  name: string;
  directory: string;
  /** Whether it holds `<name>.image`. */
  hasImage: boolean;
  /** Whether it holds `<name>.changes`. */
  hasChanges: boolean;
}

/** An image of the store, as its files describe it. */
export interface LauncherImage {
  name: string;
  /** `<store>/D/D.image`, as the store is spelled, not real. */
  imagePath: string;
  /**
   * The Pharo version as Pharo says it, `13.0`: read from meta-inf.ston's
   * `#pharoVersion`, else `D/pharo.version`, which writes `130`.
   */
  pharoVersion?: string;
  /** meta-inf.ston's `#architecture`, else the image header's format. */
  architecture?: "64" | "32";
  /** meta-inf.ston's `#originTemplate`. */
  template?: { name: string; url?: string };
  /** The VM of meta-inf.ston's first launch configuration. */
  vmId?: string;
  /** When `D.image` was last written: ISO 8601, UTC, whole seconds. */
  modified: string;
}

/** A VM running an image of the store. */
export interface LauncherProcess {
  pid: number;
  commandLine: string;
  executablePath?: string;
  /** `<store>/D/D.image`, as the command line names it. */
  imagePath: string;
  /** `D`, as the store spells it. */
  imageName: string;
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
 * What a start ran: the image, the VM, whether the start installed that VM,
 * and either the pid and log files of a detached start or the output of one
 * that waited.
 */
export interface LaunchReport {
  imagePath: string;
  displayMode: "headless" | "interactive";
  vmPath: string;
  vmId: string;
  /** The VM's slot: its directory among the VMs, which holds `vmPath`. */
  vmDirectory: string;
  /** Whether this start installed the VM first. */
  vmUpdated: boolean;
  pid?: number;
  logs?: { stdout: string; stderr: string };
  output?: { stdout: string; stderr: string };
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
}
