import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PlexusError } from "../../src/errors.js";
import { imagesContext } from "../../src/images/context.js";
import {
  checkScope,
  diskName,
  earlierScopeOfProject,
  nameOfDisk,
  scopeOfDisk,
  scopeOfProject,
  scopesNamed,
} from "../../src/images/names.js";

function code(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return error instanceof PlexusError ? error.code : String(error);
  }
  return undefined;
}

describe("names", () => {
  it("prefixes the scope to make the directory name", () => {
    expect(diskName("dev", "Pharo4Agents")).toBe("Pharo4Agents-dev");
    expect(diskName("dev", undefined)).toBe("dev");
  });

  it("takes letters, digits, dots, dashes and underscores, up to 64", () => {
    expect(diskName("a.b_c-9", undefined)).toBe("a.b_c-9");
    expect(diskName("x".repeat(64), undefined)).toHaveLength(64);
    for (const bad of ["", "-dev", ".dev", "dev/x", "../dev", "de v", "x".repeat(65), 42, undefined]) {
      expect(code(() => diskName(bad, undefined)), String(bad)).toBe("invalid-name");
    }
  });

  it("keeps the build prefix for the bases being built", () => {
    expect(code(() => diskName("plexus-build-1", undefined))).toBe("invalid-name");
    expect(nameOfDisk("plexus-build-1a2b", undefined)).toBeUndefined();
  });

  it("holds a scope to the same rule, without dashes", () => {
    expect(checkScope("Pharo4Agents")).toBe("Pharo4Agents");
    expect(checkScope("pharo_agent.evals")).toBe("pharo_agent.evals");
    expect(checkScope(undefined)).toBeUndefined();
    for (const bad of ["", "my workspace", "shop-api", "-shop", "x".repeat(65), 42]) {
      expect(code(() => checkScope(bad)), String(bad)).toBe("invalid-name");
    }
    expect(code(() => imagesContext({ scope: "a/b" }))).toBe("invalid-name");
    expect(code(() => imagesContext({ scope: "" }))).toBe("invalid-name");
  });

  // With a dash allowed, `shop-api-dev` was both `shop`'s `api-dev` and
  // `shop-api`'s `dev`.
  it("gives each disk name to one scope only", () => {
    expect(diskName("api-dev", "shop")).toBe("shop-api-dev");
    expect(nameOfDisk("shop-api-dev", "shop")).toBe("api-dev");
    expect(nameOfDisk(diskName("dev", "shop_api"), "shop")).toBeUndefined();
    expect(nameOfDisk(diskName("dev", "shop.api"), "shop")).toBeUndefined();
  });

  it("reads a directory back as a name in scope, or as out of it", () => {
    expect(nameOfDisk("Pharo4Agents-dev", "Pharo4Agents")).toBe("dev");
    expect(nameOfDisk("Pharo4Agents-Pharo4Agents-dev-pharo14", "Pharo4Agents")).toBe(
      "Pharo4Agents-dev-pharo14",
    );
    expect(nameOfDisk("Other-dev", "Pharo4Agents")).toBeUndefined();
    expect(nameOfDisk("Pharo4Agents-", "Pharo4Agents")).toBeUndefined();
    expect(nameOfDisk("Pharo4Agents", "Pharo4Agents")).toBeUndefined();
    expect(nameOfDisk("pifs-linux", undefined)).toBe("pifs-linux");
  });

  it("splits a directory into its scope and name at its first dash, or finds no scope", () => {
    expect(scopeOfDisk("shop-api-dev")).toEqual({ scope: "shop", name: "api-dev" });
    expect(scopeOfDisk("scratch_x-probe")).toEqual({ scope: "scratch_x", name: "probe" });
    expect(scopeOfDisk("dev")).toBeUndefined();
    expect(scopeOfDisk("dev-")).toBeUndefined();
    expect(scopeOfDisk("plexus-build-abc")).toBeUndefined();
  });
});

describe("a project's scope", () => {
  const caseFolds = process.platform === "darwin" || process.platform === "win32";

  it("is the directory's name and a hash of its path, so same-named directories are two scopes", () => {
    const shop = scopeOfProject("/work/shop");
    expect(shop).toMatch(/^shop\.[0-9a-f]{8}$/);
    expect(checkScope(shop)).toBe(shop);
    expect(scopeOfProject("/oss/shop")).toMatch(/^shop\.[0-9a-f]{8}$/);
    expect(scopeOfProject("/oss/shop")).not.toBe(shop);
    // One directory, however it is spelled, is one scope.
    expect(scopeOfProject("/work/shop/")).toBe(shop);
    expect(scopeOfProject("/work/./x/../shop")).toBe(shop);
  });

  it("cleans the name up as before, and cuts it to leave the hash room", () => {
    expect(scopeOfProject("/work/my app (2)/")).toMatch(/^my_app_2\.[0-9a-f]{8}$/);
    expect(scopeOfProject("/work/--")).toMatch(/^default\.[0-9a-f]{8}$/);
    const long = scopeOfProject(`/work/${"a".repeat(70)}`);
    expect(long).toHaveLength(64);
    expect(checkScope(long)).toBe(long);
  });

  it("follows links, so a project reached through one has the scope it has without", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "plexus-scope-")));
    try {
      const real = path.join(root, "real", "shop");
      fs.mkdirSync(real, { recursive: true });
      fs.symlinkSync(path.join(root, "real"), path.join(root, "link"), "junction");
      expect(scopeOfProject(path.join(root, "link", "shop"))).toBe(scopeOfProject(real));
      // A directory that is gone keeps its scope, read from the one that holds it.
      expect(scopeOfProject(path.join(root, "link", "gone"))).toBe(scopeOfProject(path.join(root, "real", "gone")));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts case in the path only where the system does", () => {
    const upper = scopeOfProject("/Work/Shop").toLowerCase();
    const lower = scopeOfProject("/work/shop").toLowerCase();
    if (caseFolds) {
      expect(upper).toBe(lower);
    } else {
      expect(upper).not.toBe(lower);
    }
  });

  it("was the directory's name alone before, which same-named directories share", () => {
    expect(earlierScopeOfProject("/work/shop")).toBe("shop");
    expect(earlierScopeOfProject("/oss/shop")).toBe("shop");
    expect(earlierScopeOfProject("/work/my app (2)/")).toBe("my_app_2");
    expect(earlierScopeOfProject("/work/--")).toBe("default");
    expect(earlierScopeOfProject(`/work/${"a".repeat(70)}`)).toBe("a".repeat(64));
  });

  it("is found by its name among the scopes of the store, with a hash or without, in any case", () => {
    const stored = ["shop.0123abcd", "Shop.89abcdef", "shop", "shop_api.0123abcd", "shop.0123abcd", "shopx.0123abcd", "shop.0123"];
    expect(scopesNamed("SHOP", stored)).toEqual(["Shop.89abcdef", "shop", "shop.0123abcd"]);
    expect(scopesNamed("shop.89ABCDEF", stored)).toEqual(["Shop.89abcdef"]);
    expect(scopesNamed("api", stored)).toEqual([]);
  });
});

describe("the home", () => {
  it("is absolute whatever the caller gave", () => {
    expect(imagesContext({ home: "relative/home" }).home).toBe(path.resolve("relative/home"));
  });
});
