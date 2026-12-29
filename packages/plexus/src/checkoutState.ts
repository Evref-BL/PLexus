/**
 * What of the project's checkout an image just made for it does not fit: git
 * says it, from what is on this machine. Without git, or when it does not
 * answer in time, nothing is known.
 */
import { execFile } from "node:child_process";
import { sourceDirectory } from "./checkout.js";

/** Where a checkout and an image made for it differ, though nobody changed either. */
export interface CheckoutGaps {
  /** The packages a sparse checkout leaves off the disk, and how many it has in all. */
  sparse?: { missing: string[]; packages: number };
  /**
   * The commit the image has the project's code of, when it is not the
   * checkout's: how many commits only the checkout has, how many only the
   * image has, and the packages that differ between the two.
   */
  otherCommit?: { commit: string; checkoutOnly: number; imageOnly: number; packages: string[] };
}

const gitTimeoutMs = 5_000;

/**
 * Compares the checkout at `root` with the commits the image was made with,
 * one for each project it has: the first that the clone knows is its own.
 */
export async function checkoutGaps(root: string, commits: readonly string[]): Promise<CheckoutGaps> {
  const signal = AbortSignal.timeout(gitTimeoutMs);
  const git = (args: string[], input = "") => runGit(root, args, input, signal);
  try {
    const source = sourceDirectory(root).split(/[\\/]+/).filter((each) => each !== "" && each !== ".").join("/");
    const under = source === "" ? "" : `${source}/`;
    const packageOf = (file: string) => file.slice(under.length).split("/")[0]!;
    // A tag of S says that a sparse checkout leaves the file out.
    const listed = fields(await git(["ls-files", "-v", "-z", "--", `:(glob)${under}*/package.st`]));
    const missing = listed.filter((each) => /^s /i.test(each)).map((each) => packageOf(each.slice(2))).sort();
    const packages = new Set(listed.map((each) => packageOf(each.slice(2))));
    const otherCommit = await commitGap(git, commits, under, packages, packageOf);
    return {
      ...(missing.length === 0 ? {} : { sparse: { missing, packages: packages.size } }),
      ...(otherCommit === undefined ? {} : { otherCommit }),
    };
  } catch {
    return {};
  }
}

async function commitGap(
  git: (args: string[], input?: string) => Promise<string>,
  commits: readonly string[],
  under: string,
  packages: ReadonlySet<string>,
  packageOf: (file: string) => string,
): Promise<CheckoutGaps["otherCommit"]> {
  if (commits.length === 0) {
    return undefined;
  }
  const known = (await git(["cat-file", "--batch-check"], commits.map((each) => `${each}\n`).join(""))).split("\n");
  const commit = known.map((line) => /^([0-9a-f]+) commit /.exec(line)?.[1]).find((id) => id !== undefined);
  if (commit === undefined) {
    return undefined;
  }
  const [counts, changed] = await Promise.all([
    git(["rev-list", "--left-right", "--count", `${commit}...HEAD`]),
    git(["diff", "--name-only", "--no-renames", "-z", commit, "HEAD", "--", under === "" ? "." : under]),
  ]);
  const files = fields(changed);
  // One the checkout has no more was a package too: its package.st went with it.
  const gone = files.filter((file) => /^[^/]+\/package\.st$/.test(file.slice(under.length))).map(packageOf);
  const all = new Set([...packages, ...gone]);
  const differing = [...new Set(files.map(packageOf))].filter((each) => all.has(each)).sort();
  if (differing.length === 0) {
    return undefined;
  }
  const [imageOnly, checkoutOnly] = counts.trim().split(/\s+/).map(Number);
  return { commit, checkoutOnly: checkoutOnly!, imageOnly: imageOnly!, packages: differing };
}

function fields(text: string): string[] {
  return text.split("\0").filter((each) => each !== "");
}

/** What git prints: it takes no lock, and fetches nothing that a partial clone lacks. */
function runGit(root: string, args: string[], input: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      ["-c", "protocol.allow=never", ...args],
      { cwd: root, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" }, windowsHide: true, maxBuffer: 256 * 1024 * 1024, signal },
      (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
    );
    // A git that is not there, or ended before it read, says so by its error.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}
