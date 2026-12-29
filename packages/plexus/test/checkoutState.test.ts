import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkoutGaps } from "../src/checkoutState.js";
import { tempHome } from "./support/fakeLauncher.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A clone with a commit of these packages, by the file each holds beside its package.st. */
function project(packages: Record<string, string>, source = "src") {
  const root = path.join(tempHome(), "project");
  fs.mkdirSync(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd: root, encoding: "utf8" }).trim();
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const commit = (files: Record<string, string> = {}, message = "work") => {
    for (const [file, text] of Object.entries(files)) {
      write(file, text);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  if (source !== "") {
    write(".project", `{\n\t'srcDirectory' : '${source}'\n}`);
  }
  const files = Object.entries(packages).flatMap(([name, text]) => [
    [path.posix.join(source, name, "package.st"), `Package { #name : '${name}' }`],
    [path.posix.join(source, name, "A.class.st"), text],
  ]);
  return { root, git, commit, first: commit(Object.fromEntries(files)) };
}

const elsewhere = "0123456789012345678901234567890123456789";

describe("what of a checkout an image does not fit", () => {
  it("is nothing when the checkout is whole and its packages are those the image was made with", async () => {
    const { root, commit, first } = project({ Core: "a", Tests: "b" });
    expect(await checkoutGaps(root, [elsewhere, first])).toEqual({});
    commit({ "README.md": "no package", "src/notes/plan.txt": "no package either" });
    expect(await checkoutGaps(root, [first])).toEqual({});
    // A change not committed is the user's.
    fs.writeFileSync(path.join(root, "src", "Core", "A.class.st"), "changed");
    expect(await checkoutGaps(root, [first])).toEqual({});
  });

  it("is the packages a sparse checkout leaves off the disk", async () => {
    const { root, git, first } = project({ Core: "a", Tests: "b", Tools: "c" });
    git("sparse-checkout", "set", "src/Core");
    expect(fs.readdirSync(path.join(root, "src"))).toEqual(["Core"]);
    expect(await checkoutGaps(root, [first])).toEqual({ sparse: { missing: ["Tests", "Tools"], packages: 3 } });
    // The index then names a directory in place of its files.
    git("sparse-checkout", "set", "--sparse-index", "src/Core");
    expect(await checkoutGaps(root, [])).toEqual({ sparse: { missing: ["Tests", "Tools"], packages: 3 } });
  });

  it.each(["src", "", "code/pharo"])("is the packages that differ from the commit the image was made with, in source directory '%s'", async (source) => {
    const { root, git, commit, first } = project({ Core: "a", Old: "b", Tests: "c" }, source);
    const at = (file: string) => path.posix.join(source, file);
    git("rm", "-q", "-r", at("Old"));
    const second = commit({ [at("Core/A.class.st")]: "newer", [at("New/package.st")]: "Package { #name : 'New' }", "docs/page.md": "x" });

    expect(await checkoutGaps(root, [elsewhere, first])).toEqual({
      otherCommit: { commit: first, checkoutOnly: 1, imageOnly: 0, packages: ["Core", "New", "Old"] },
    });
    git("checkout", "-q", "-b", "back", first);
    expect((await checkoutGaps(root, [second])).otherCommit).toMatchObject({ commit: second, checkoutOnly: 0, imageOnly: 1 });
    commit({ [at("Tests/A.class.st")]: "mine" });
    expect((await checkoutGaps(root, [second])).otherCommit).toMatchObject({ checkoutOnly: 1, imageOnly: 1, packages: ["Core", "New", "Old", "Tests"] });
  });

  it("is unknown when the clone has none of the commits, is none, or git is not there", async () => {
    const { root, commit, first } = project({ Core: "a" });
    commit({ "src/Core/A.class.st": "newer" });
    expect(await checkoutGaps(root, [elsewhere])).toEqual({});
    expect(await checkoutGaps(tempHome(), [first])).toEqual({});
    expect(await checkoutGaps(path.join(root, "gone"), [first])).toEqual({});
    vi.stubEnv("PATH", "");
    vi.stubEnv("Path", "");
    expect(await checkoutGaps(root, [first])).toEqual({});
  });
});
