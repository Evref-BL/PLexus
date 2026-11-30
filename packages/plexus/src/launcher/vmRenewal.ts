/**
 * What to do about a Pharo VM that cannot run an image.
 *
 * PLexus fills a VM slot (`140-x64`) once and runs from it for good, so a
 * VM gets old, and a system update can leave it unable to start an image: the
 * one PLexus built its image cache with aborted on macOS 27 while allocating
 * the heap. It still answers `--version`, so nothing short of a launch shows
 * it. Removing the slot is the repair: the next start installs a VM that is
 * missing, the current one. PLexus says so rather than doing it, since a VM
 * error from another cause would remove a VM that running images use.
 */

import type { LaunchReport } from "./models.js";

// The Pharo VM's own report of a fatal error, printed before it exits, so
// before any image code could have run.
const vmFatalErrorBanner = "VM Error";

/**
 * The repair for a launch whose VM stopped with its fatal-error report, or
 * nothing when the output shows no such report.
 *
 * @param vmOutput what the VM wrote before it stopped
 * @param launch the report of the launch, naming the VM
 */
export function vmRenewalHint(vmOutput: string, launch: LaunchReport): string | undefined {
  if (!vmOutput.includes(vmFatalErrorBanner)) {
    return undefined;
  }
  if (launch.vmUpdated) {
    // Removing it again would download the same VM and fail the same way.
    return `The Pharo VM ${launch.vmId} was installed by this launch, so it is the current one,`
      + " and it still stopped before its image ran: renewing it will not help on this system.";
  }
  return `The Pharo VM ${launch.vmId} stopped before its image ran, which a VM older than this system can do.`
    + ` Remove ${launch.vmDirectory} and start again: the current VM is installed in its place.`;
}
