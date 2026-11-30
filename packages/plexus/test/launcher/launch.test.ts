import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { startImage } from "../../src/launcher/launch.js";
import { homeProfile, type Profile } from "../../src/launcher/profile.js";
import { tempHome } from "../support/fakeLauncher.js";
import { stubDownloads } from "../support/fetchStub.js";

// A VM that says what it was given, from where, and what the image's script asks.
const echoVm = `#!/bin/sh
echo "cwd=$(pwd -P)"
echo "args=$*"
case "$*" in
  *fail*) echo "VM Error: it failed" >&2; exit 3 ;;
  *stubborn*) trap '' TERM; sleep 30 ;;
  *hang*) sleep 30 ;;
esac
`;

function setup(options: { vm?: boolean; version?: string } = {}): { profile: Profile; staging: () => string } {
  const home = tempHome();
  const profile = homeProfile(home);
  const directory = path.join(profile.imagesDir, "dev");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "dev.image"), "image");
  fs.writeFileSync(path.join(directory, "dev.changes"), "");
  if (options.version !== "") {
    fs.writeFileSync(path.join(directory, "pharo.version"), options.version ?? "140");
  }
  if (options.vm !== false) {
    const vm = path.join(profile.vmsDir, "140-x64", "pharo");
    fs.mkdirSync(path.dirname(vm), { recursive: true });
    fs.writeFileSync(vm, echoVm, { mode: 0o755 });
  }
  let staged = 0;
  return { profile, staging: () => path.join(home, "tmp", `staging-${staged++}`) };
}

const posix = process.platform !== "win32";

describe("a start that waits", () => {
  it.runIf(posix)("runs the image's VM on it, from its directory, and answers what the VM wrote", async () => {
    const { profile, staging } = setup();
    const imagePath = path.join(profile.imagesDir, "dev", "dev.image");

    const result = await startImage(
      profile,
      { image: "dev", script: "/x/prepare.st", detached: false, displayMode: "headless" },
      { staging, timeoutMs: 10_000 },
    );

    expect(result.ok).toBe(true);
    expect(result.launch).toMatchObject({
      vmId: "140-x64",
      vmDirectory: path.join(profile.vmsDir, "140-x64"),
      vmUpdated: false,
    });
    expect(result.launch?.output?.stdout).toContain(`cwd=${fs.realpathSync(path.dirname(imagePath))}`);
    expect(result.launch?.output?.stdout).toContain(`args=--headless ${imagePath} eval /x/prepare.st`);
  });

  it.runIf(posix)("shows the VM its window when asked", async () => {
    const { profile, staging } = setup();

    const result = await startImage(
      profile,
      { image: "dev", detached: false, displayMode: "interactive" },
      { staging, timeoutMs: 10_000 },
    );

    expect(result.launch?.output?.stdout).toContain(`args=${path.join(profile.imagesDir, "dev", "dev.image")}\n`);
  });

  it.runIf(posix)("says how the VM ended when it failed, with what it wrote", async () => {
    const { profile, staging } = setup();

    const result = await startImage(
      profile,
      { image: "dev", script: "fail", detached: false, displayMode: "headless" },
      { staging, timeoutMs: 10_000 },
    );

    expect(result).toMatchObject({ ok: false, diagnostic: "The VM exited with code 3." });
    expect(result.launch?.output?.stderr).toBe("VM Error: it failed\n");
  });

  // The shell's sleep keeps the output open after the VM stopped, as a
  // process a VM started can.
  it.runIf(posix)("stops a VM that runs past its time, though a process it started holds its output", async () => {
    const { profile, staging } = setup();

    const result = await startImage(
      profile,
      { image: "dev", script: "hang", detached: false, displayMode: "headless" },
      { staging, timeoutMs: 1_000 },
    );

    expect(result).toMatchObject({ ok: false, diagnostic: "The VM was stopped after 1 s." });
    expect(result.launch?.output?.stdout).toContain("args=");
  }, 10_000);

  it.runIf(posix)("kills a VM that runs past its time and ignores the request to stop", async () => {
    const { profile, staging } = setup();

    const result = await startImage(
      profile,
      { image: "dev", script: "stubborn", detached: false, displayMode: "headless" },
      { staging, timeoutMs: 1_000 },
    );

    expect(result).toMatchObject({ ok: false, diagnostic: "The VM was stopped after 1 s." });
    expect(result.launch?.output?.stdout).toContain("args=");
  }, 15_000);
});

describe("a detached start", () => {
  it.runIf(posix)("answers the VM's pid at once, and writes its output to its logs", async () => {
    const { profile, staging } = setup();

    const result = await startImage(
      profile,
      { image: "dev", detached: true, displayMode: "headless" },
      { staging, timeoutMs: 10_000 },
    );

    expect(result.ok).toBe(true);
    expect(result.launch?.pid).toBeGreaterThan(0);
    const logs = result.launch!.logs!;
    expect(path.dirname(logs.stdout)).toBe(profile.logsDir);
    expect(path.basename(logs.stdout)).toMatch(/-dev-launch\.out\.log$/);
    const deadline = Date.now() + 5_000;
    while (!fs.readFileSync(logs.stdout, "utf8").includes("args=") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(fs.readFileSync(logs.stdout, "utf8")).toContain("args=--headless");
  });
});

describe("a start that cannot run", () => {
  it("names the image the store lacks", async () => {
    const { profile, staging } = setup();

    expect(
      await startImage(profile, { image: "other", detached: true, displayMode: "headless" }, { staging, timeoutMs: 1 }),
    ).toEqual({ ok: false, diagnostic: `There is no image other in ${profile.imagesDir}.` });
  });

  it("says when nothing dates the image", async () => {
    const { profile, staging } = setup({ version: "" });

    const result = await startImage(
      profile,
      { image: "dev", detached: true, displayMode: "headless" },
      { staging, timeoutMs: 1 },
    );

    expect(result.diagnostic).toContain("Cannot tell which VM dev needs");
  });

  it("says why the VM could not be installed", async () => {
    const { profile, staging } = setup({ vm: false });
    stubDownloads({});

    const result = await startImage(
      profile,
      { image: "dev", detached: true, displayMode: "headless" },
      { staging, timeoutMs: 1 },
    );

    expect(result.ok).toBe(false);
    expect(result.diagnostic).toMatch(/^Could not install VM 140-x64: files\.pharo\.org has no VM of Pharo 14\.0 for /);
  });
});
