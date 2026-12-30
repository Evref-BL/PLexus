import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultPharoMcpVersion } from "../../src/config/pharoMcpVersion.js";
import { basesRoot, storeRoot, tmpRoot } from "../../src/home.js";
import {
  baseKey,
  basesCapBytes,
  evictBases,
  failedTelemetryBaseRetryMs,
  recentlyUsedBaseMs,
  unusedBaseMs,
} from "../../src/images/bases.js";
import { create } from "../../src/images/create.js";
import { buildPrefix } from "../../src/images/names.js";
import { imageFiles, imageIdentity, ownerOf, readProperties } from "../../src/images/store.js";
import type { StartImageInput } from "../../src/launcher/models.js";
import type { CreateOptions } from "../../src/types.js";
import { plexusVersion } from "../../src/version.js";
import { removalsFail } from "../support/removals.js";
import {
  failed,
  FakeLauncher,
  ok,
  tempHome,
  testContext,
  writeLauncherImage,
} from "../support/fakeLauncher.js";

const template = { name: "Pharo 14.0 - 64bit", category: "Official distributions" };
const options = { template: template.name, category: template.category };
const pin = defaultPharoMcpVersion;
const key = baseKey(template.name, template.category, pin);
const failedTelemetryKey = `${baseKey(template.name, template.category, pin, true)}.failed`;

function setup(scope?: string) {
  const home = tempHome();
  const launcher = new FakeLauncher(home);
  const context = testContext(home, launcher, scope === undefined ? {} : { scope });
  return { home, launcher, context };
}

/** A base as a build leaves it: the image, and the path its metadata names, renamed to base. */
function writeBase(home: string, baseName: string, content = "image"): string {
  const dir = path.join(basesRoot(home), baseName);
  writeLauncherImage(dir, "base", template.name);
  fs.writeFileSync(path.join(dir, "base.image"), content);
  fs.mkdirSync(path.join(dir, "pharo-local", "iceberg"), { recursive: true });
  fs.writeFileSync(path.join(dir, "pharo-local", "iceberg", "clone.txt"), "clone");
  return dir;
}

/** The bases and failure records, without the stamps saying when each base was last used. */
function bases(home: string): string[] {
  return listing(basesRoot(home)).filter((name) => !name.endsWith(".used"));
}

function listing(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** Creates the image, and says whether its identity told is that of the image the store then holds. */
async function toldIdentity(context: ReturnType<typeof testContext>, name: string, given: CreateOptions): Promise<void> {
  const told: string[] = [];
  await create(context, name, { ...given, onCreated: (identity) => told.push(identity) });
  expect(told).toEqual([imageIdentity(imageFiles(context, name))]);
}

describe("create", () => {
  it("tells the identity of the image it made, from a base, a script or another image", async () => {
    const { home, context } = setup("Scope");
    writeBase(home, key);
    const script = path.join(home, "load.st");
    fs.writeFileSync(script, "nil");

    await toldIdentity(context, "dev", { ...options, disposable: true });
    await toldIdentity(context, "scripted", { ...options, script });
    await toldIdentity(context, "copied", { from: "dev" });
  });
});

describe("create without a script", () => {
  it("copies the base for its template, renamed as the image", async () => {
    const { home, launcher, context } = setup("Scope");
    writeBase(home, key);

    const created = await create(context, "dev", { ...options });

    const dir = path.join(storeRoot(home), "Scope-dev");
    expect(created).toMatchObject({
      name: "dev",
      path: path.join(dir, "Scope-dev.image"),
      state: "stopped",
      running: false,
      fromBase: true,
      template: template.name,
      pharoVersion: "14.0",
      mcp: { source: "pin", version: pin },
    });
    expect(typeof created.seconds).toBe("number");
    expect(launcher.calls).toEqual([]);
    expect(listing(dir)).toEqual([
      "Pharo14.0-64bit.sources",
      "Scope-dev.changes",
      "Scope-dev.image",
      "meta-inf.ston",
      "pharo-local",
      "pharo.version",
      "plexus",
    ]);
    expect(fs.readFileSync(path.join(dir, "pharo-local", "iceberg", "clone.txt"), "utf8")).toBe("clone");
    expect(readProperties(path.join(dir, "plexus", "created.properties"))).toMatchObject({
      template: template.name,
      category: template.category,
      mcp: `pin:${pin}`,
      plexus: plexusVersion,
      telemetry: "off",
      "telemetry.reason": "not-asked",
    });
    expect(created.telemetry).toEqual({ on: false, reason: "not-asked" });
    expect(listing(tmpRoot(home))).toEqual([]);
  });

  it("copies the base again when a rebuild swaps a new one in during the copy, and never makes an image of both", async () => {
    const { home, context } = setup();
    const base = writeBase(home, key, "image of the old base");
    fs.writeFileSync(path.join(base, "base.changes"), "changes of the old base");
    const rebuilt = writeBase(home, "rebuilt", "image of the new base");
    fs.writeFileSync(path.join(rebuilt, "base.changes"), "changes of the new base");
    // A rebuild moves the old base aside and renames the new one in, here
    // once the copy has copied the image or its changes, not yet both.
    const copyFile = fs.copyFileSync.bind(fs);
    const copying = vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
      copyFile(from, to, mode);
      if (fs.existsSync(rebuilt) && path.basename(String(from)).startsWith("base.")) {
        fs.renameSync(base, path.join(home, "aside"));
        fs.renameSync(rebuilt, base);
      }
    });
    try {
      await create(context, "dev", { ...options });
    } finally {
      copying.mockRestore();
    }

    const dir = path.join(storeRoot(home), "dev");
    expect(fs.readFileSync(path.join(dir, "dev.image"), "utf8")).toBe("image of the new base");
    expect(fs.readFileSync(path.join(dir, "dev.changes"), "utf8")).toBe("changes of the new base");
    expect(listing(tmpRoot(home))).toEqual([]);
  });

  it("waits for the new base while a rebuild has moved the old one out, and says when none comes", async () => {
    for (const comes of [true, false]) {
      const { home, context } = setup();
      const base = writeBase(home, key, "image of the old base");
      const rebuilt = writeBase(home, "rebuilt", "image of the new base");
      const copyFile = fs.copyFileSync.bind(fs);
      const copying = vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
        copyFile(from, to, mode);
        if (!fs.existsSync(path.join(home, "aside"))) {
          fs.renameSync(base, path.join(home, "aside"));
        }
      });
      const began = context.now();
      const sleep = context.sleep;
      context.sleep = async (ms) => {
        await sleep(ms);
        if (comes && context.now() - began >= 10_000 && fs.existsSync(rebuilt)) {
          fs.renameSync(rebuilt, base);
        }
      };
      try {
        const created = create(context, "dev", { ...options });
        if (comes) {
          await created;
          expect(fs.readFileSync(path.join(storeRoot(home), "dev", "dev.image"), "utf8")).toBe("image of the new base");
        } else {
          await expect(created).rejects.toMatchObject({
            code: "create-failed",
            message: expect.stringContaining("The base this image is copied from is gone. Create the image again"),
          });
          expect(listing(storeRoot(home))).toEqual([]);
        }
      } finally {
        copying.mockRestore();
      }
      expect(listing(tmpRoot(home))).toEqual([]);
    }
  });

  it("records a disposable image as one, which it says from then on", async () => {
    const { home, context } = setup("Scope");
    writeBase(home, key);

    const created = await create(context, "probe", { ...options, disposable: true });
    const plain = await create(context, "dev", { ...options });

    expect(created.disposable).toBe(true);
    expect(readProperties(path.join(storeRoot(home), "Scope-probe", "plexus", "created.properties"))?.disposable).toBe("true");
    expect(plain).not.toHaveProperty("disposable");
    expect(readProperties(path.join(storeRoot(home), "Scope-dev", "plexus", "created.properties"))).not.toHaveProperty("disposable");
  });

  it("builds the base first when there is none, then reuses it", async () => {
    const { home, launcher, context } = setup();
    let prepareScript = "";
    launcher.prepareAnswer = (input: StartImageInput) => {
      prepareScript = fs.readFileSync(input.script!, "utf8");
      fs.writeFileSync(path.join(path.dirname(input.script!), "prepare-status.properties"), "status=ok\r");
      return ok();
    };

    const first = await create(context, "dev", { ...options });

    expect(first.fromBase).toBe(false);
    const [createImage] = launcher.called("createImage") as Array<Record<string, unknown>>;
    expect(createImage).toMatchObject({
      template: template.name,
      category: template.category,
    });
    expect(createImage).not.toHaveProperty("noLaunch");
    const buildName = createImage.image as string;
    expect(buildName).toMatch(new RegExp(`^plexus-build-${process.pid}-[0-9a-f]{8}$`));
    expect(launcher.called("startImage")).toEqual([
      {
        image: buildName,
        script: path.join(storeRoot(home), buildName, "plexus", "prepare.st"),
        detached: false,
        displayMode: "headless",
        reach: {
          file: path.join(storeRoot(home), buildName, "plexus", "prepare-status.properties"),
          withinMs: 300_000,
        },
      },
    ]);
    // Said before anything loads: the VM is stopped when it is not said in time.
    expect(prepareScript).toMatch(new RegExp(`'status=reached'[^]*commitish: 'v${pin}'`));
    expect(prepareScript.indexOf("Metacello")).toBeGreaterThan(prepareScript.indexOf("'status=reached'"));

    expect(listing(storeRoot(home))).toEqual(["dev"]);
    expect(listing(path.join(basesRoot(home), key))).toEqual([
      "Pharo14.0-64bit.sources",
      "base.changes",
      "base.image",
      "meta-inf.ston",
      "pharo.version",
    ]);

    const second = await create(context, "other", { ...options });
    expect(second.fromBase).toBe(true);
    expect(launcher.called("createImage")).toHaveLength(1);
  });

  it("deletes the clones the preparation forgot, within the build's directory and nowhere else", async () => {
    const { home, launcher, context } = setup();
    const elsewhere = path.join(home, "shared", "iceberg", "Evref-BL", "MCP");
    fs.mkdirSync(elsewhere, { recursive: true });
    let clone = "";
    launcher.prepareAnswer = (input: StartImageInput) => {
      const dir = path.dirname(path.dirname(input.script!));
      clone = path.join(dir, "pharo-local", "iceberg", "Evref-BL", "MCP");
      fs.mkdirSync(path.join(clone, ".git"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "plexus", "prepare-status.properties"),
        `status=ok\rtelemetry=off\rclone=${clone}\rclone=${elsewhere}\rclone=${dir}\r`,
      );
      return ok();
    };

    await create(context, "dev", { ...options });

    expect(fs.existsSync(path.join(basesRoot(home), key, "pharo-local", "iceberg", "Evref-BL", "MCP"))).toBe(false);
    expect(fs.existsSync(path.join(storeRoot(home), "dev", "pharo-local", "iceberg", "Evref-BL", "MCP"))).toBe(false);
    expect(fs.existsSync(path.join(basesRoot(home), key, "base.image"))).toBe(true);
    expect(fs.existsSync(elsewhere)).toBe(true);
  });

  it("takes the category from the template list when none is given", async () => {
    const { home, launcher, context } = setup();
    launcher.templatesByCategory = { "Official distributions": [template.name], Deprecated: ["Pharo 9.0"] };
    writeBase(home, key);

    await create(context, "dev", { template: template.name });
    expect(launcher.called("catalog")).toHaveLength(1);
    expect(launcher.called("createImage")).toEqual([]);
    expect(readProperties(path.join(storeRoot(home), "dev", "plexus", "created.properties"))).toMatchObject({
      category: template.category,
    });
  });

  it("creates from the current stable Pharo when no template is named, and from a version's template", async () => {
    const { home, launcher, context } = setup();
    launcher.templatesByCategory = {
      "Official distributions": ["Pharo 15.0 - 64bit (development version, latest)", template.name],
    };
    writeBase(home, key);

    for (const [name, options] of [
      ["dev", {}],
      ["blank", { template: " " }],
      ["version", { template: "14" }],
    ] as const) {
      expect((await create(context, name, options)).template, name).toBe(template.name);
      expect(readProperties(path.join(storeRoot(home), name, "plexus", "created.properties")), name).toMatchObject({
        template: template.name,
        category: template.category,
      });
    }
    expect(launcher.called("createImage")).toEqual([]);
  });

  it("refuses an ambiguous or unknown template before making anything", async () => {
    const { home, launcher, context } = setup();
    launcher.templatesByCategory = { A: ["Pharo 14.0"], B: ["Pharo 14.0"] };

    await expect(create(context, "dev", { template: "Pharo 14.0" })).rejects.toMatchObject({
      code: "ambiguous-template",
      details: { categories: ["A", "B"] },
    });
    await expect(create(context, "dev", { template: "Pharo 99" })).rejects.toMatchObject({
      code: "unknown-template",
      message: "There is no template named Pharo 99. image_templates lists the templates there are.",
    });
    expect(launcher.called("createImage")).toEqual([]);
    expect(listing(storeRoot(home))).toEqual([]);
  });

  it("refuses a name that is taken, in any state", async () => {
    const { home, context } = setup();
    fs.mkdirSync(path.join(storeRoot(home), "dev"), { recursive: true });
    await expect(create(context, "dev", { ...options })).rejects.toMatchObject({
      code: "image-exists",
      message: "Image dev already exists: choose another name, or image_start it if it is yours.",
    });
  });

  it("removes a build whose preparation failed and says why", async () => {
    const { home, launcher, context } = setup();
    launcher.prepareAnswer = (input) => {
      fs.writeFileSync(
        path.join(path.dirname(input.script!), "prepare-status.properties"),
        "status=failed\rmessage=Error: Could not resolve: BaselineOfMCP\r",
      );
      return failed("exit 1");
    };

    const error = await create(context, "dev", { ...options }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "create-failed" });
    expect((error as Error).message).toContain("Loading MCP failed: Error: Could not resolve: BaselineOfMCP");
    expect(listing(storeRoot(home))).toEqual([]);
    expect(bases(home)).toEqual([]);
  });

  it("says why the preparation failed when its build cannot be removed either", async () => {
    const { home, launcher, context } = setup();
    launcher.prepareAnswer = (input) => {
      fs.writeFileSync(
        path.join(path.dirname(input.script!), "prepare-status.properties"),
        "status=failed\rmessage=Error: Could not resolve: BaselineOfMCP\r",
      );
      return failed("exit 1");
    };
    const restore = removalsFail(home);

    try {
      await expect(create(context, "dev", { ...options })).rejects.toMatchObject({
        code: "create-failed",
        message: expect.stringContaining("Could not resolve: BaselineOfMCP"),
      });
    } finally {
      restore();
    }
    expect(fs.readdirSync(storeRoot(home)).filter((entry) => entry.startsWith(buildPrefix))).toHaveLength(1);
  });

  it("says what the VM printed when the preparation ended without a status", async () => {
    const { launcher, context } = setup();
    launcher.prepareAnswer = () => ({
      ...ok(),
      launch: {
        by: "vm" as const,
        imagePath: "/images/dev/dev.image",
        displayMode: "headless" as const,
        vmPath: "/vms/140-x64/Pharo",
        vmId: "140-x64",
        vmDirectory: "/vms/140-x64",
        vmUpdated: false,
        output: {
          stdout: `${"x".repeat(600)}Loaded nothing\n`,
          stderr: "Error: eval failed: MessageNotUnderstood\n",
        },
      },
    });

    const error = (await create(context, "dev", { ...options }).catch((caught: unknown) => caught)) as Error;
    expect(error).toMatchObject({ code: "create-failed" });
    expect(error.message).toContain(
      "The preparation ended without saying whether MCP loaded.\nIts error output ends with:\nError: eval failed: MessageNotUnderstood\nIts output ends with:\n…",
    );
    expect(error.message).toContain("xLoaded nothing");
  });

  it("says what the VM printed when it failed without a status", async () => {
    const { home, launcher, context } = setup();
    launcher.prepareAnswer = () => ({
      ...failed("The VM exited with code 1."),
      launch: {
        vmId: "140-x64",
        vmDirectory: "/vms/140-x64",
        vmUpdated: false,
        output: {
          stdout: "",
          stderr: "\n\u001b[31mPrimitiveFailed: primitive #createDirectory: in UnixStore failed\n\u001b[0mUnixStore(ProtoObject)>>primitiveFailed:\n\u001b[0m",
        },
      },
    });

    await expect(create(context, "dev", { ...options })).rejects.toMatchObject({
      code: "create-failed",
      message: [
        `Building the base for ${template.name} failed.`,
        "The VM exited with code 1.",
        "It printed:",
        "PrimitiveFailed: primitive #createDirectory: in UnixStore failed",
        "UnixStore(ProtoObject)>>primitiveFailed:",
      ].join("\n"),
    });
    expect(bases(home)).toEqual([]);
  });

  it("lists no template when it is given with its category", async () => {
    const { launcher, context } = setup();

    await create(context, "dev", { ...options });

    expect(launcher.called("catalog")).toEqual([]);
    expect(launcher.called("createImage")).toHaveLength(1);
  });

  it("says why when the catalog cannot be fetched, and makes nothing", async () => {
    const { home, launcher, context } = setup();
    launcher.catalogAnswer = () => failed("no network");

    await expect(create(context, "dev", { template: template.name })).rejects.toMatchObject({
      code: "launcher-failed",
      message: expect.stringContaining("no network"),
    });
    expect(launcher.called("createImage")).toEqual([]);
    expect(listing(storeRoot(home))).toEqual([]);
  });

  it("says what the launcher said when it could not make the image", async () => {
    const { home, launcher, context } = setup();
    launcher.createAnswer = () => failed("Cannot download the template.");

    await expect(create(context, "dev", { ...options })).rejects.toMatchObject({
      code: "create-failed",
      message: expect.stringContaining("Cannot download the template."),
    });
    expect(listing(storeRoot(home))).toEqual([]);
  });

  it("uses the base another create finished first", async () => {
    const { home, launcher, context } = setup();
    launcher.prepareAnswer = (input) => {
      fs.writeFileSync(path.join(path.dirname(input.script!), "prepare-status.properties"), "status=ok\r");
      writeBase(home, key, "theirs");
      return ok();
    };

    const created = await create(context, "dev", { ...options });

    expect(created.fromBase).toBe(false);
    expect(fs.readFileSync(path.join(storeRoot(home), "dev", "dev.image"), "utf8")).toBe("theirs");
    expect(listing(storeRoot(home))).toEqual(["dev"]);
    expect(bases(home)).toEqual([key]);
  });

  it("removes a build that failed for any reason, and keeps nothing of it", async () => {
    const { home, launcher, context } = setup();
    launcher.prepareAnswer = () => {
      throw new Error("The launcher went away.");
    };

    await expect(create(context, "dev", { ...options })).rejects.toThrow("The launcher went away.");
    expect(listing(storeRoot(home))).toEqual([]);
    expect(listing(tmpRoot(home))).toEqual([]);
  });

  it("removes what a create that was killed left, and keeps what a running one works on", async () => {
    const { home, context } = setup();
    writeBase(home, key);
    const dead = 2_147_483_646;
    const leftovers = [
      path.join(storeRoot(home), `plexus-build-${dead}-0a0a0a0a`),
      path.join(tmpRoot(home), `Scope-dev-${dead}-0b0b0b0b`),
      // A base it was removing beside the bases, on another volume than tmp.
      path.join(basesRoot(home), `plexus-build-${dead}-0e0e0e0e`),
    ];
    const working = [
      path.join(storeRoot(home), `plexus-build-${process.pid}-0c0c0c0c`),
      path.join(basesRoot(home), `plexus-build-${process.pid}-0f0f0f0f`),
      path.join(tmpRoot(home), `Scope-dev-${process.pid}-0d0d0d0d`),
      path.join(tmpRoot(home), "not-ours"),
    ];
    for (const dir of [...leftovers, ...working]) {
      fs.mkdirSync(path.join(dir, "plexus"), { recursive: true });
    }

    await create(context, "dev", { ...options });

    expect(leftovers.filter((dir) => fs.existsSync(dir))).toEqual([]);
    expect(working.filter((dir) => fs.existsSync(dir))).toEqual(working);
    expect(listing(storeRoot(home))).toEqual(["dev", `plexus-build-${process.pid}-0c0c0c0c`]);
  });

  it("with telemetry, builds a base of its own that loads MCP's Telemetry group, and keeps the other", async () => {
    const { home, launcher, context } = setup();
    writeBase(home, key);
    const prepared: string[] = [];
    launcher.prepareAnswer = (input: StartImageInput) => {
      prepared.push(fs.readFileSync(input.script!, "utf8"));
      fs.writeFileSync(path.join(path.dirname(input.script!), "prepare-status.properties"), "status=ok\r");
      return ok();
    };
    const enrolled = { ...context, telemetry: true };

    const created = await create(enrolled, "dev", { ...options });
    expect(created.fromBase).toBe(false);
    expect(created.telemetry).toEqual({ on: true });
    expect(readProperties(path.join(storeRoot(home), "dev", "plexus", "created.properties"))).toMatchObject({ telemetry: "on" });
    expect(prepared).toHaveLength(1);
    expect(prepared[0]).toContain("    load: #( 'default' 'Telemetry' ).");
    expect(bases(home)).toEqual([key, baseKey(template.name, template.category, pin, true)].sort());

    expect((await create(enrolled, "again", { ...options })).fromBase).toBe(true);
    expect((await create(context, "plain", { ...options })).fromBase).toBe(true);
    expect(launcher.called("createImage")).toHaveLength(1);
  });

  it("with telemetry, uses the base without it when the base with it cannot be built", async () => {
    const { home, launcher, context } = setup();
    writeBase(home, key);
    launcher.prepareAnswer = (input: StartImageInput) => {
      fs.writeFileSync(
        path.join(path.dirname(input.script!), "prepare-status.properties"),
        "status=failed\rmessage=Error: Could not resolve: BaselineOfOpenTelemetry\r",
      );
      return failed("exit 1");
    };

    const created = await create({ ...context, telemetry: true }, "dev", { ...options });
    expect(created).toMatchObject({ name: "dev", state: "stopped", fromBase: true });
    expect(fs.existsSync(created.path)).toBe(true);
    expect(bases(home)).toEqual([key, failedTelemetryKey].sort());
    // The failure is said, not passed over: the image records nothing, and why.
    const said = {
      on: false,
      reason: "base-failed",
      detail: "Loading MCP failed: Error: Could not resolve: BaselineOfOpenTelemetry exit 1",
    };
    expect(created.telemetry).toEqual(said);
    expect(readProperties(path.join(storeRoot(home), "dev", "plexus", "created.properties"))).toMatchObject({
      telemetry: "off",
      "telemetry.reason": "base-failed",
      "telemetry.detail": said.detail,
    });
  });

  it("with telemetry, copies the base without it for a day after the base with it failed, then tries again", async () => {
    const { home, launcher, context } = setup();
    writeBase(home, key);
    const failing = (input: StartImageInput) => {
      fs.writeFileSync(path.join(path.dirname(input.script!), "prepare-status.properties"), "status=failed\rmessage=offline\r");
      return failed("exit 1");
    };
    launcher.prepareAnswer = failing;
    const enrolled = { ...context, telemetry: true };

    await create(enrolled, "first", { ...options });
    expect(launcher.called("createImage")).toHaveLength(1);

    context.clock.now += failedTelemetryBaseRetryMs - 1;
    const second = await create(enrolled, "second", { ...options });
    expect(second.fromBase).toBe(true);
    expect(second.telemetry).toEqual({
      on: false,
      reason: "base-failed",
      detail: "Loading MCP failed: offline exit 1",
    });
    expect(launcher.called("createImage")).toHaveLength(1);

    context.clock.now += 1;
    launcher.prepareAnswer = undefined;
    expect((await create(enrolled, "third", { ...options })).fromBase).toBe(false);
    expect(launcher.called("createImage")).toHaveLength(2);
    expect(bases(home)).toEqual([key, baseKey(template.name, template.category, pin, true)].sort());
  });

  it("with telemetry, tries the base with it at once for a new pin, and remembers nothing when no base could be had", async () => {
    const { home, launcher, context } = setup();
    fs.mkdirSync(basesRoot(home), { recursive: true });
    fs.writeFileSync(path.join(basesRoot(home), `${baseKey(template.name, template.category, "0.0.1", true)}.failed`), `${context.clock.now}\n`);
    launcher.createAnswer = () => failed("no template");

    await expect(create({ ...context, telemetry: true }, "dev", { ...options })).rejects.toThrow();

    expect(launcher.called("createImage")).toHaveLength(2);
    expect(bases(home)).not.toContain(failedTelemetryKey);
  });

  it("stamps a base each time a create copies it", async () => {
    const { home, context } = setup();
    writeBase(home, key);
    const stamp = () => fs.readFileSync(path.join(basesRoot(home), `${key}.used`), "utf8");

    await create(context, "dev", { ...options });
    expect(stamp()).toBe(`${context.clock.now}\n`);
    context.clock.now += 60_000;
    await create(context, "again", { ...options });
    expect(stamp()).toBe(`${context.clock.now}\n`);
  });

  it("keeps the bases of other pins, which another PLexus sharing the home may be copying", async () => {
    const { home, context } = setup();
    const otherPin = baseKey(template.name, template.category, "3.6.0");
    writeBase(home, otherPin);
    fs.writeFileSync(path.join(basesRoot(home), `${otherPin}.used`), `${context.clock.now - 60_000}\n`);
    fs.mkdirSync(path.join(basesRoot(home), "notes"));

    await create(context, "dev", { ...options });

    expect(bases(home)).toEqual([key, "notes", otherPin].sort());
  });

  it("keeps its bases out of reach of a release that removes the bases of other pins", async () => {
    const { home, context } = setup();
    await create(context, "dev", { ...options });

    // What PLexus 0.16 to 0.20 do once they built a base of their pin.
    const theirs = path.join(home, "bases");
    const theirPin = "3.8.0";
    for (const entry of fs.readdirSync(theirs)) {
      if (/-mcp-[^/\\]+$/.test(entry) && !entry.endsWith(`-mcp-${theirPin}`)) {
        fs.rmSync(path.join(theirs, entry), { recursive: true, force: true });
      }
    }

    expect(fs.existsSync(path.join(basesRoot(home), key, "base.image"))).toBe(true);
  });
});

describe("bases that follow their builds", () => {
  const development = { name: "Pharo 15.0 - 64bit (development version, latest)", category: "Official distributions" };
  const fromDevelopment = { template: development.name, category: development.category };
  const developmentKey = baseKey(development.name, development.category, pin);
  const record = (home: string, suffix: string) => fs.readFileSync(path.join(basesRoot(home), `${developmentKey}${suffix}`), "utf8");
  const imageOf = (home: string, name: string) => fs.readFileSync(path.join(storeRoot(home), name, `${name}.image`), "utf8");

  it("builds a development template's base again when its archive's build changed, and copies it while it has not", async () => {
    const { home, launcher, context } = setup();
    writeBase(home, developmentKey, "kept by an earlier release");
    launcher.archiveBuilds[development.name] = '"a"';

    const unrecorded = await create(context, "first", fromDevelopment);
    expect(unrecorded.fromBase).toBe(false);
    expect(imageOf(home, "first")).toBe("image");
    expect(record(home, ".build")).toBe('"a"\n');

    fs.writeFileSync(path.join(basesRoot(home), developmentKey, "base.image"), "build a");
    const same = await create(context, "second", fromDevelopment);
    expect(same.fromBase).toBe(true);
    expect(imageOf(home, "second")).toBe("build a");
    expect(launcher.called("createImage")).toHaveLength(1);

    launcher.archiveBuilds[development.name] = '"b"';
    const changed = await create(context, "third", fromDevelopment);
    expect(changed.fromBase).toBe(false);
    expect(imageOf(home, "third")).toBe("image");
    expect(record(home, ".build")).toBe('"b"\n');
    expect(bases(home)).toEqual([developmentKey, `${developmentKey}.build`]);
    expect(listing(tmpRoot(home))).toEqual([]);
  });

  it("copies a development template's base when its archive's server says nothing", async () => {
    const { home, launcher, context } = setup();
    writeBase(home, developmentKey, "kept");

    const created = await create(context, "offline", fromDevelopment);

    expect(created.fromBase).toBe(true);
    expect(imageOf(home, "offline")).toBe("kept");
    expect(launcher.called("templateBuild")).toHaveLength(1);
  });

  it("copies a stable template's base whatever its archive says, and builds it again when asked fresh", async () => {
    const { home, launcher, context } = setup();
    writeBase(home, key, "kept");
    launcher.archiveBuilds[template.name] = '"b"';

    const copied = await create(context, "copied", { ...options });
    expect(copied.fromBase).toBe(true);
    expect(imageOf(home, "copied")).toBe("kept");
    expect(launcher.called("templateBuild")).toEqual([]);

    const fresh = await create(context, "fresh", { ...options, fresh: true });
    expect(fresh.fromBase).toBe(false);
    expect(imageOf(home, "fresh")).toBe("image");
    expect(fs.readFileSync(path.join(basesRoot(home), `${key}.build`), "utf8")).toBe('"b"\n');
  });

  it("copies the earlier base when building from the current build fails, says why, and tries that build only once", async () => {
    const { home, launcher, context } = setup();
    writeBase(home, developmentKey, "build a");
    fs.writeFileSync(path.join(basesRoot(home), `${developmentKey}.build`), '"a"\n');
    launcher.archiveBuilds[development.name] = '"b"';
    launcher.createAnswer = () => failed("The archive is broken.");

    const first = await create(context, "first", fromDevelopment);
    expect(first.olderBuild).toContain("The archive is broken");
    expect(imageOf(home, "first")).toBe("build a");
    expect(record(home, ".build")).toBe('"a"\n');
    expect(record(home, ".build-failed")).toMatch(/^"b"\n.*The archive is broken/);

    const second = await create(context, "second", fromDevelopment);
    expect(second.olderBuild).toContain("The archive is broken");
    expect(launcher.called("createImage")).toHaveLength(1);

    launcher.createAnswer = undefined;
    launcher.archiveBuilds[development.name] = '"c"';
    const mended = await create(context, "third", fromDevelopment);
    expect(mended.olderBuild).toBeUndefined();
    expect(imageOf(home, "third")).toBe("image");
    expect(record(home, ".build")).toBe('"c"\n');
    expect(bases(home)).toEqual([developmentKey, `${developmentKey}.build`]);
  });

  it("copies the earlier base and says why when building from the current build fails with any error", async () => {
    const { home, launcher, context } = setup();
    writeBase(home, developmentKey, "build a");
    fs.writeFileSync(path.join(basesRoot(home), `${developmentKey}.build`), '"a"\n');
    launcher.archiveBuilds[development.name] = '"b"';
    launcher.prepareAnswer = () => {
      throw new Error("The launcher went away.");
    };

    const created = await create(context, "first", fromDevelopment);

    expect(created.fromBase).toBe(true);
    expect(created.olderBuild).toContain("The launcher went away.");
    expect(imageOf(home, "first")).toBe("build a");
    expect(record(home, ".build")).toBe('"a"\n');
    expect(record(home, ".build-failed")).toMatch(/^"b"\n.*The launcher went away/);
  });

  it("keeps the earlier base in place until the new one, renamed beside it first, can take its place", async () => {
    const { home, launcher, context } = setup();
    const earlier = writeBase(home, developmentKey, "build a");
    fs.writeFileSync(path.join(basesRoot(home), `${developmentKey}.build`), '"a"\n');
    launcher.archiveBuilds[development.name] = '"b"';
    const rename = fs.renameSync.bind(fs);
    const renames: [string, string][] = [];
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      renames.push([String(from), String(to)]);
      rename(from, to);
    }) as typeof fs.renameSync);

    try {
      await create(context, "first", fromDevelopment);
    } finally {
      spy.mockRestore();
    }

    const staged = renames.findIndex(
      ([from, to]) => path.dirname(from) === storeRoot(home) && path.dirname(to) === basesRoot(home),
    );
    const movedOut = renames.findIndex(([from]) => from === earlier);
    expect(staged).toBeGreaterThanOrEqual(0);
    expect(movedOut).toBeGreaterThan(staged);
    expect(renames[movedOut + 1]).toEqual([renames[staged][1], earlier]);
  });

  it("copies a new base another create put in place while its own rebuild failed, and says nothing of the failure", async () => {
    const { home, launcher, context } = setup();
    const earlier = writeBase(home, developmentKey, "build a");
    fs.writeFileSync(path.join(basesRoot(home), `${developmentKey}.build`), '"a"\n');
    launcher.archiveBuilds[development.name] = '"b"';
    const theirs = writeBase(home, "theirs", "theirs");
    launcher.createAnswer = () => {
      // Another create swaps its new base in while this one builds.
      fs.renameSync(earlier, path.join(home, "aside"));
      fs.renameSync(theirs, earlier);
      fs.writeFileSync(path.join(basesRoot(home), `${developmentKey}.build`), '"b"\n');
      return failed("The archive is broken.");
    };

    const created = await create(context, "first", fromDevelopment);

    expect(created.olderBuild).toBeUndefined();
    expect(imageOf(home, "first")).toBe("theirs");
    expect(fs.existsSync(path.join(basesRoot(home), `${developmentKey}.build-failed`))).toBe(false);
  });

  // Windows holds a directory just written for a moment, and only there does a rename wait for it.
  it.runIf(process.platform === "win32")("makes the images of creates at the same moment, each building the base again, while a new base is held", async () => {
    const { home, launcher, context } = setup();
    // The held rename is tried again on the real clock, so the creates wait on it too.
    context.now = () => Date.now();
    context.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    writeBase(home, developmentKey, "build a");
    fs.writeFileSync(path.join(basesRoot(home), `${developmentKey}.build`), '"a"\n');
    launcher.archiveBuilds[development.name] = '"b"';

    const base = path.join(basesRoot(home), developmentKey);
    const rename = fs.renameSync.bind(fs);
    const held = new Set<string>();
    const renaming = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      // Every new base but the first is held once as it takes its place, after the earlier one was moved out.
      if (String(to) === base && !held.has(String(from)) && held.add(String(from)).size > 1) {
        throw Object.assign(new Error(`EPERM: operation not permitted, rename '${String(from)}'`), { code: "EPERM" });
      }
      rename(from, to);
    });

    const names = ["first", "second", "third"];
    const created = await Promise.allSettled(names.map((name) => create(context, name, fromDevelopment)));
    renaming.mockRestore();

    expect(created.map((one) => (one.status === "rejected" ? String(one.reason) : "created"))).toEqual(names.map(() => "created"));
    expect(names.map((name) => imageOf(home, name))).toEqual(names.map(() => "image"));
    expect(listing(tmpRoot(home))).toEqual([]);
  });

  it("keeps the earlier base and says why when the new one cannot take its place", async () => {
    const { home, launcher, context } = setup();
    const earlier = writeBase(home, developmentKey, "build a");
    fs.writeFileSync(path.join(basesRoot(home), `${developmentKey}.build`), '"a"\n');
    launcher.archiveBuilds[development.name] = '"b"';
    const rename = fs.renameSync.bind(fs);
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === earlier && path.basename(String(from)).startsWith(buildPrefix)) {
        throw Object.assign(new Error(`EIO: i/o error, rename '${String(from)}'`), { code: "EIO" });
      }
      rename(from, to);
    }) as typeof fs.renameSync);

    let created: Awaited<ReturnType<typeof create>>;
    try {
      created = await create(context, "first", fromDevelopment);
    } finally {
      spy.mockRestore();
    }

    expect(created.fromBase).toBe(true);
    expect(created.olderBuild).toContain("EIO");
    expect(imageOf(home, "first")).toBe("build a");
    expect(record(home, ".build")).toBe('"a"\n');
    expect(listing(storeRoot(home))).toEqual(["first"]);
    expect(bases(home)).toEqual([developmentKey, `${developmentKey}.build`]);

    // The build itself did not fail: the next create builds it again.
    const next = await create(context, "second", fromDevelopment);
    expect(next.fromBase).toBe(false);
    expect(record(home, ".build")).toBe('"b"\n');
    expect(launcher.called("createImage")).toHaveLength(2);
  });

  it("records the new build even when the base it replaced cannot be removed", async () => {
    const { home, launcher, context } = setup();
    writeBase(home, developmentKey, "build a");
    fs.writeFileSync(path.join(basesRoot(home), `${developmentKey}.build`), '"a"\n');
    launcher.archiveBuilds[development.name] = '"b"';
    const replaced = (target: fs.PathLike) => path.basename(String(target)).startsWith(`${developmentKey}-`);
    const busy = (target: fs.PathLike) =>
      Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${String(target)}'`), { code: "EBUSY" });
    const remove = fs.promises.rm.bind(fs.promises);
    const removeSync = fs.rmSync.bind(fs);
    const spies = [
      vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
        if (replaced(target)) {
          throw busy(target);
        }
        await remove(target, options);
      }),
      vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
        if (replaced(target)) {
          throw busy(target);
        }
        removeSync(target, options);
      }),
    ];

    let created: Awaited<ReturnType<typeof create>>;
    try {
      created = await create(context, "first", fromDevelopment);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }

    expect(created.fromBase).toBe(false);
    expect(imageOf(home, "first")).toBe("image");
    expect(record(home, ".build")).toBe('"b"\n');
    // Left for the sweep, named after this process.
    expect(listing(tmpRoot(home)).map(ownerOf)).toEqual([process.pid]);
  });

  it("fails as before when there is no earlier base to copy", async () => {
    const { home, launcher, context } = setup();
    launcher.archiveBuilds[development.name] = '"a"';
    launcher.createAnswer = () => failed("The archive is broken.");

    await expect(create(context, "first", fromDevelopment)).rejects.toThrow(/The archive is broken/);
    expect(bases(home)).toEqual([]);
  });
});

describe("evicting bases", () => {
  const day = 24 * 60 * 60_000;

  /** A base of `bytes` bytes that a create last copied `daysAgo` days ago. */
  function baseUsed(home: string, now: number, name: string, daysAgo: number, bytes = 10): void {
    const dir = path.join(basesRoot(home), name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "base.image"), "x".repeat(bytes));
    fs.writeFileSync(path.join(basesRoot(home), `${name}.used`), `${now - daysAgo * day}\n`);
  }

  it("removes a base no create used for thirty days, whatever its pin, and keeps the others", async () => {
    const { home, context } = setup();
    const now = context.clock.now;
    baseUsed(home, now, "a-mcp-1.0.0", 31);
    baseUsed(home, now, "b-mcp-1.0.0", 29);
    baseUsed(home, now, `c-mcp-${pin}`, 45);

    await evictBases(context);

    expect(listing(basesRoot(home))).toEqual(["b-mcp-1.0.0", "b-mcp-1.0.0.used"]);
    expect(unusedBaseMs).toBe(30 * day);
  });

  it("removes what a base records about its builds with it, and the records of a base already gone", async () => {
    const { home, context } = setup();
    const now = context.clock.now;
    baseUsed(home, now, "old-mcp-1.0.0", 31);
    baseUsed(home, now, "kept-mcp-1.0.0", 1);
    for (const name of ["old-mcp-1.0.0", "kept-mcp-1.0.0", "gone-mcp-1.0.0"]) {
      fs.writeFileSync(path.join(basesRoot(home), `${name}.build`), '"a"\n');
      fs.writeFileSync(path.join(basesRoot(home), `${name}.build-failed`), '"b"\nwhy\n');
    }

    await evictBases(context);

    expect(listing(basesRoot(home))).toEqual([
      "kept-mcp-1.0.0",
      "kept-mcp-1.0.0.build",
      "kept-mcp-1.0.0.build-failed",
      "kept-mcp-1.0.0.used",
    ]);
  });

  it("beyond the size cap, removes the least recently used first, but never one used within a day", async () => {
    const { home, context } = setup();
    const now = context.clock.now;
    baseUsed(home, now, "oldest", 5, 100);
    baseUsed(home, now, "older", 3, 100);
    baseUsed(home, now, "old", 2, 100);
    baseUsed(home, now, "copying", 0.5, 100);
    baseUsed(home, now, "just-built", 0, 100);

    await evictBases(context, { capBytes: 300 });
    expect(bases(home)).toEqual(["copying", "just-built", "old"]);

    await evictBases(context, { capBytes: 50 });
    expect(bases(home)).toEqual(["copying", "just-built"]);
    expect(recentlyUsedBaseMs).toBe(day);
    expect(basesCapBytes).toBe(5 * 1024 ** 3);
  });

  it("counts an unstamped base as used when its directory last changed", async () => {
    const { home, context } = setup();
    for (const [name, daysAgo] of [["fresh", 1], ["stale", 40]] as const) {
      const dir = path.join(basesRoot(home), name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "base.image"), "x");
      const at = new Date(context.clock.now - daysAgo * day);
      fs.utimesSync(dir, at, at);
    }

    await evictBases(context);

    expect(bases(home)).toEqual(["fresh"]);
  });

  it("removes a failure record once it no longer holds its base back", async () => {
    const { home, context } = setup();
    fs.mkdirSync(basesRoot(home), { recursive: true });
    fs.writeFileSync(path.join(basesRoot(home), "recent.failed"), `${context.clock.now - 60_000}\nwhy\n`);
    fs.writeFileSync(path.join(basesRoot(home), "spent.failed"), `${context.clock.now - failedTelemetryBaseRetryMs}\nwhy\n`);

    await evictBases(context);

    expect(bases(home)).toEqual(["recent.failed"]);
  });

  it("never removes the base a create is copying, which it stamped first", async () => {
    const { home, context } = setup();
    baseUsed(home, context.clock.now, key, 90);

    await create(context, "dev", { ...options });
    await evictBases(context, { capBytes: 0 });

    expect(fs.existsSync(path.join(basesRoot(home), key, "base.image"))).toBe(true);
  });

  it("leaves a base being removed to the sweep of leftovers, and never counts it as a base", async () => {
    const { home, context } = setup();
    const now = context.clock.now;
    baseUsed(home, now, "kept", 1, 10);
    const removing = path.join(basesRoot(home), `${buildPrefix}${process.pid}-0a0a0a0a`);
    fs.mkdirSync(removing, { recursive: true });
    fs.writeFileSync(path.join(removing, "base.image"), "x".repeat(1_000));
    // Counted as a base, its last change would make it a recent one, whose
    // size would push the older base out under the cap.
    const recently = new Date(now - 60_000);
    fs.utimesSync(removing, recently, recently);

    await evictBases(context, { capBytes: 100 });

    expect(fs.existsSync(path.join(basesRoot(home), "kept"))).toBe(true);
    expect(fs.existsSync(removing)).toBe(true);
  });

  it("keeps a base a create stamped while the eviction was removing an older one", async () => {
    const { home, context } = setup();
    const now = context.clock.now;
    baseUsed(home, now, "older", 40);
    baseUsed(home, now, "copying", 35);

    const evicting = evictBases(context);
    // A create in this process stamps it while the removal of the older base waits.
    fs.writeFileSync(path.join(basesRoot(home), "copying.used"), `${now}\n`);
    await evicting;

    expect(bases(home)).toEqual(["copying"]);
  });
});

describe("create with a script", () => {
  function script(home: string): string {
    const file = path.join(home, "load-mcp.st");
    fs.writeFileSync(file, "Metacello new load.");
    return file;
  }

  it("builds the image apart, renames it in marked as building, and files the script in once", async () => {
    const { home, launcher, context } = setup("Scope");
    const loader = script(home);
    let building: unknown;
    let prepareScript = "";
    launcher.prepareAnswer = (input) => {
      const plexus = path.dirname(input.script!);
      building = JSON.parse(fs.readFileSync(path.join(plexus, "building"), "utf8"));
      prepareScript = fs.readFileSync(input.script!, "utf8");
      fs.writeFileSync(path.join(plexus, "prepare-status.properties"), "status=ok\r");
      return ok();
    };

    const created = await create(context, "mcp", { ...options, script: loader });

    const [createImage] = launcher.called("createImage") as Array<Record<string, unknown>>;
    expect(createImage.image).toMatch(new RegExp(`^plexus-build-${process.pid}-[0-9a-f]{8}$`));
    expect(launcher.called("startImage")).toEqual([
      expect.objectContaining({
        image: "Scope-mcp",
        script: path.join(storeRoot(home), "Scope-mcp", "plexus", "prepare.st"),
      }),
    ]);
    expect(building).toEqual({ pid: process.pid, at: new Date(context.now()).toISOString() });
    expect(prepareScript).toContain(`'${loader.replace(/\\/g, "/")}' asFileReference fileIn.`);
    expect(prepareScript).not.toContain("Metacello new\n");
    expect(created).toMatchObject({
      name: "mcp",
      path: path.join(storeRoot(home), "Scope-mcp", "Scope-mcp.image"),
      fromBase: false,
      mcp: { source: "script", script: loader },
    });
    expect(created.state).toBe("stopped");
    expect(created.mcp).toEqual({ source: "script", script: loader });
    const dir = path.join(storeRoot(home), "Scope-mcp");
    // On Windows a link leads to the local directory, which is made for it.
    expect(listing(dir).filter((entry) => entry !== "pharo-local")).toEqual([
      "Pharo14.0-64bit.sources",
      "Scope-mcp.changes",
      "Scope-mcp.image",
      "meta-inf.ston",
      "pharo.version",
      "plexus",
    ]);
    expect(listing(path.join(dir, "plexus"))).toEqual(["created.properties"]);
    expect(listing(storeRoot(home))).toEqual(["Scope-mcp"]);
    expect(bases(home)).toEqual([]);
    expect(created).not.toHaveProperty("telemetry");
  });

  it("records whether what the script loaded has MCP's OpenTelemetry backend, as the image said", async () => {
    for (const [said, telemetry] of [
      ["on", { on: true }],
      ["off", { on: false, reason: "no-backend" }],
    ] as const) {
      const { home, launcher, context } = setup();
      launcher.prepareAnswer = (input) => {
        fs.writeFileSync(path.join(path.dirname(input.script!), "prepare-status.properties"), `status=ok\rtelemetry=${said}\r`);
        return ok();
      };

      const created = await create(context, "mcp", { ...options, script: script(home) });

      expect(created.telemetry).toEqual(telemetry);
      expect(readProperties(path.join(storeRoot(home), "mcp", "plexus", "created.properties"))?.telemetry).toBe(said);
    }
  });

  it("leaves alone the image of a create that took the name meanwhile", async () => {
    const { home, launcher, context } = setup();
    launcher.createAnswer = (input) => {
      writeLauncherImage(launcher.imageDir(input.image), input.image);
      writeLauncherImage(launcher.imageDir("mcp"), "mcp");
      fs.writeFileSync(path.join(launcher.imageDir("mcp"), "mcp.image"), "theirs");
      return ok();
    };

    await expect(create(context, "mcp", { ...options, script: script(home) })).rejects.toMatchObject({
      code: "image-exists",
      message: "Image mcp already exists: choose another name, or image_start it if it is yours.",
    });
    expect(listing(storeRoot(home))).toEqual(["mcp"]);
    expect(fs.readFileSync(path.join(storeRoot(home), "mcp", "mcp.image"), "utf8")).toBe("theirs");
    expect(launcher.called("startImage")).toEqual([]);
  });

  it("removes its build when the launcher could not make the image", async () => {
    const { home, launcher, context } = setup();
    launcher.createAnswer = (input) => {
      fs.mkdirSync(launcher.imageDir(input.image), { recursive: true });
      return failed("Cannot download the template.");
    };

    await expect(create(context, "mcp", { ...options, script: script(home) })).rejects.toMatchObject({
      code: "create-failed",
      message: expect.stringContaining("Cannot download the template."),
    });
    expect(listing(storeRoot(home))).toEqual([]);
  });

  it("records the script for every start when asked", async () => {
    const { home, context } = setup();
    const loader = script(home);

    const created = await create(context, "mcp", { ...options, script: loader, everyStart: true });

    expect(created.mcp).toEqual({ source: "script", script: loader, everyStart: true });
    expect(fs.readFileSync(path.join(storeRoot(home), "mcp", "plexus", "on-start"), "utf8")).toBe(`${loader}\n`);
  });

  it("removes the image when the script fails", async () => {
    const { home, launcher, context } = setup();
    launcher.prepareAnswer = (input) => {
      fs.writeFileSync(
        path.join(path.dirname(input.script!), "prepare-status.properties"),
        "status=failed\rmessage=SyntaxErrorNotification\r",
      );
      return failed("exit 1");
    };

    await expect(create(context, "mcp", { ...options, script: script(home) })).rejects.toMatchObject({
      code: "create-failed",
      message: expect.stringContaining("SyntaxErrorNotification"),
    });
    expect(listing(storeRoot(home))).toEqual([]);
  });

  it("says why the script failed when the image cannot be removed either", async () => {
    const { home, launcher, context } = setup();
    launcher.prepareAnswer = (input) => {
      fs.writeFileSync(
        path.join(path.dirname(input.script!), "prepare-status.properties"),
        "status=failed\rmessage=SyntaxErrorNotification\r",
      );
      return failed("exit 1");
    };
    const restore = removalsFail(home);

    try {
      await expect(create(context, "mcp", { ...options, script: script(home) })).rejects.toMatchObject({
        code: "create-failed",
        message: expect.stringContaining("SyntaxErrorNotification"),
      });
    } finally {
      restore();
    }
    expect(listing(storeRoot(home))).toContain("mcp");
    // Its marker names no holder: the image soon lists as unfinished, which a delete removes.
    expect(fs.readFileSync(path.join(storeRoot(home), "mcp", "plexus", "building"), "utf8")).toBe("");
  });

  it("refuses a script that is not there, and every-start without one", async () => {
    const { home, context } = setup();
    await expect(
      create(context, "mcp", { ...options, script: path.join(home, "missing.st") }),
    ).rejects.toMatchObject({ code: "script-not-found" });
    await expect(create(context, "mcp", { ...options, everyStart: true })).rejects.toMatchObject({
      code: "invalid-arguments",
      message: "everyStart needs a script.",
    });
  });
});

describe("the base key", () => {
  it("names the template, its category and the pin", () => {
    expect(baseKey("Pharo 14.0 - 64bit (development version, latest)", "Official distributions", "3.7.0")).toMatch(
      /^pharo-14-0-64bit-development-version-lat-[0-9a-f]{8}-mcp-3\.7\.0$/,
    );
    expect(baseKey("T", "A", "1.0.0")).not.toBe(baseKey("T", "B", "1.0.0"));
    expect(baseKey("T", "A", "1.0.0", true)).toBe(`${baseKey("T", "A", "1.0.0").slice(0, -"-mcp-1.0.0".length)}-telemetry-mcp-1.0.0`);
    expect(baseKey("x".repeat(80), "A", "1.0.0").split("-")[0]).toHaveLength(40);
  });
});
