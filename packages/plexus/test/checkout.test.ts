import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repositoryName } from "../src/checkout.js";
import { tempHome } from "./support/fakeLauncher.js";

/** A clone in `<directory>/<folder>`, or a bare one, with this git config, and a linked worktree of it. */
function cloneWithWorktree(folder: string, config?: string, bare = false): { clone: string; worktree: string } {
  const temporary = tempHome();
  const clone = path.join(temporary, folder);
  const common = bare ? clone : path.join(clone, ".git");
  const own = path.join(common, "worktrees", "task");
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, "commondir"), "../..\n");
  if (config !== undefined) {
    fs.writeFileSync(path.join(common, "config"), config);
  }
  const worktree = path.join(temporary, "a-card-of-the-board");
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${own.replaceAll("\\", "/")}\n`);
  return { clone, worktree };
}

const remote = (name: string, url: string) => `[remote "${name}"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n`;

describe("the name of a checkout's repository", () => {
  it.each([
    ["https://github.com/owner/Project.git", "Project"],
    ["https://github.com/owner/Project/", "Project"],
    ["git@github.com:owner/my.project.git", "my.project"],
    ["host:Project", "Project"],
    ["/srv/git/Project/.git", "Project"],
    ['"C:\\\\clones\\\\Project"', "Project"],
    ["https://github.com/owner/Project.git # a comment", "Project"],
  ])("is its remote's, %s, in the clone and in its worktrees", (url, name) => {
    const { clone, worktree } = cloneWithWorktree("work", `[core]\n\tbare = false\n${remote("origin", url)}`);
    expect([repositoryName(clone), repositoryName(worktree)]).toEqual([name, name]);
  });

  it("is origin's among several remotes, and the only one's whatever its name", () => {
    const several = remote("fork", "https://example.org/me/Mine.git") + remote("origin", "https://example.org/owner/Project.git");
    expect(repositoryName(cloneWithWorktree("work", several).worktree)).toBe("Project");
    expect(repositoryName(cloneWithWorktree("work", remote("upstream", "https://example.org/owner/Project.git")).worktree)).toBe("Project");
  });

  it("is the main worktree's directory when no remote says it", () => {
    const branch = '[branch "main"]\n\tremote = .\n\turl = https://example.org/owner/Other.git\n';
    for (const config of [undefined, branch, remote("a", "https://x.org/A") + remote("b", "https://x.org/B"), remote("origin", "..")]) {
      const { clone, worktree } = cloneWithWorktree("Project", config);
      expect([repositoryName(clone), repositoryName(worktree)]).toEqual(["Project", "Project"]);
    }
    expect(repositoryName(cloneWithWorktree("Project.git", undefined, true).worktree)).toBe("Project");
    expect(repositoryName(cloneWithWorktree(path.join("Project", ".bare"), undefined, true).worktree)).toBe("Project");
  });

  it("is a submodule's remote's, and the checkout's directory when git's files say nothing", () => {
    const temporary = tempHome();
    const submodule = path.join(temporary, "parent", "lib");
    const modules = path.join(temporary, "parent", ".git", "modules", "lib");
    fs.mkdirSync(submodule, { recursive: true });
    fs.mkdirSync(modules, { recursive: true });
    fs.writeFileSync(path.join(submodule, ".git"), "gitdir: ../.git/modules/lib\n");
    expect(repositoryName(submodule)).toBe("lib");
    fs.writeFileSync(path.join(modules, "config"), remote("origin", "https://example.org/owner/Project.git"));
    expect(repositoryName(submodule)).toBe("Project");

    fs.writeFileSync(path.join(submodule, ".git"), "gitdir: /gone/from/here\n");
    expect(repositoryName(submodule)).toBe("lib");
    fs.writeFileSync(path.join(submodule, ".git"), "nothing git reads\n");
    expect(repositoryName(submodule)).toBe("lib");
    fs.rmSync(path.join(submodule, ".git"));
    expect(repositoryName(submodule)).toBe("lib");
  });
});
