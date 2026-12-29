/** The project's git checkout, as its files say it: nothing here runs git, which `checkoutState.ts` does. */
import fs from "node:fs";
import path from "node:path";

/**
 * The root of the git checkout holding `directory`, as git finds it: the
 * nearest directory, it or one above it, with a `.git` entry, a directory in
 * a clone and a file in a linked worktree. None outside any checkout.
 */
export function checkoutHolding(directory: string): string | undefined {
  let current = path.resolve(directory);
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

/**
 * The name of the repository the checkout is of, which its worktrees share
 * whatever their directories are named: its remote's, `origin` or the only
 * one, as git names a clone of it; without a remote, its main worktree's
 * directory; otherwise its own directory.
 */
export function repositoryName(root: string): string {
  const own = path.basename(path.resolve(root));
  const git = gitDirectories(root);
  if (git === undefined) {
    return own;
  }
  const remotes = remoteUrls(path.join(git.common, "config"));
  const url = remotes.get("origin") ?? (remotes.size === 1 ? [...remotes.values()][0] : undefined);
  const named = url === undefined ? undefined : cloneName(url);
  if (named !== undefined) {
    return named;
  }
  // A bare repository may be the hidden directory of a folder of worktrees.
  return git.linked ? (cloneName(git.common.replace(/[\\/]\.[^\\/]+$/, "")) ?? own) : own;
}

/** Where git keeps what the worktrees of the checkout share, and whether it is a linked worktree. */
function gitDirectories(root: string): { common: string; linked: boolean } | undefined {
  const entry = path.join(root, ".git");
  try {
    if (fs.statSync(entry).isDirectory()) {
      return { common: entry, linked: false };
    }
    const given = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(entry, "utf8"))?.[1];
    if (given === undefined) {
      return undefined;
    }
    const own = path.resolve(root, given);
    const shared = path.join(own, "commondir");
    // A submodule's .git is a file too, and names no common directory.
    return fs.existsSync(shared)
      ? { common: path.resolve(own, fs.readFileSync(shared, "utf8").trim()), linked: true }
      : { common: own, linked: false };
  } catch {
    return undefined;
  }
}

/** The first URL of each remote a git config file names. */
function remoteUrls(config: string): Map<string, string> {
  const urls = new Map<string, string>();
  let text: string;
  try {
    text = fs.readFileSync(config, "utf8");
  } catch {
    return urls;
  }
  let remote: string | undefined;
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (/^\s*\[/.test(line)) {
      remote = /^\s*\[\s*remote\s+"(.*)"\s*\]/i.exec(line)?.[1];
      continue;
    }
    const url = /^\s*url\s*=\s*(?:"(.*)"|([^#;]*))/i.exec(line);
    if (remote !== undefined && url !== null && !urls.has(remote)) {
      // A Windows path is written with its backslashes doubled.
      urls.set(remote, (url[1] ?? url[2]!).trim().replaceAll("\\\\", "\\"));
    }
  }
  return urls;
}

/** The directory git makes for a clone of this URL or path. */
function cloneName(url: string): string | undefined {
  const last = url
    .replace(/[\\/]+$/, "")
    .replace(/[\\/]\.git$/, "")
    .split(/[\\/:]/)
    .at(-1)!
    .replace(/\.git$/, "");
  return last === "" || last === "." || last === ".." ? undefined : last;
}

/**
 * The Tonel packages of the checkout: those of its source directory, the one
 * its `.project` names, else its root.
 */
export function checkoutPackages(root: string): string[] {
  const directory = path.join(root, sourceDirectory(root));
  try {
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((each) => each.isDirectory() && fs.existsSync(path.join(directory, each.name, "package.st")))
      .map((each) => each.name)
      .sort();
  } catch {
    // No source directory: it holds none.
    return [];
  }
}

/** The directory of the checkout its packages are in, as its `.project` names it; empty for its root. */
export function sourceDirectory(root: string): string {
  try {
    const project = fs.readFileSync(path.join(root, ".project"), "utf8");
    return /'srcDirectory'\s*:\s*'((?:[^']|'')*)'/.exec(project)?.[1]?.replaceAll("''", "'") ?? "";
  } catch {
    return "";
  }
}
