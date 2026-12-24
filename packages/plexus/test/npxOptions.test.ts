import path from "node:path";
import { describe, expect, it } from "vitest";
import { leaveOutNpxOptions } from "../src/npxOptions.js";

describe("the environment of the images plexus starts", () => {
  it("holds none of the options npx was started with", () => {
    const env = {
      npm_command: "exec",
      npm_config_location: "global",
      npm_config_package: "@evref-bl/plexus",
      npm_config_call: "plexus mcp",
      npm_config_prefix: "/",
      npm_config_local_prefix: "/",
      npm_config_globalconfig: path.resolve("/", "etc/npmrc"),
      npm_config_global_ignore_file: path.resolve("/", "etc/npmignore"),
      npm_config_registry: "r",
    };
    leaveOutNpxOptions(env);
    expect(env).toEqual({ npm_command: "exec", npm_config_local_prefix: "/", npm_config_registry: "r" });
  });

  it("keeps the machine's npm settings the user names", () => {
    const env = { npm_command: "exec", npm_config_prefix: "/", npm_config_local_prefix: "/", npm_config_globalconfig: "/home/me/npmrc" };
    leaveOutNpxOptions(env);
    expect(env).toEqual({ npm_command: "exec", npm_config_local_prefix: "/", npm_config_globalconfig: "/home/me/npmrc" });
  });

  it("keeps the user's own", () => {
    for (const own of [
      { npm_command: "exec", npm_config_prefix: "/home/me/.npm-global", npm_config_local_prefix: "/project", npm_config_globalconfig: "/home/me/.npm-global/etc/npmrc" },
      { npm_config_location: "global", npm_config_prefix: "/" },
    ]) {
      const env = { ...own };
      leaveOutNpxOptions(env);
      expect(env).toEqual(own);
    }
  });
});
