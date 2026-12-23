import path from "node:path";

/**
 * Takes out of `env` the options that `npx` was started with and hands on as
 * variables: the images PLexus starts run in this environment. An `npm` that
 * Pharo code runs would take them for its own: with a location of `global`,
 * `npm install` installs for the whole machine and not into the project, and
 * with a package named, `npx` runs that one and not its own. A prefix set for
 * the user is kept: only `--prefix` sets it to the local one. The settings of
 * the machine that npm then looks for under that prefix go with it.
 */
export function leaveOutNpxOptions(env: NodeJS.ProcessEnv = process.env): void {
  if (env.npm_command !== "exec") return;
  delete env.npm_config_location;
  delete env.npm_config_package;
  delete env.npm_config_call;
  const prefix = env.npm_config_prefix;
  if (prefix === undefined || prefix !== env.npm_config_local_prefix) return;
  delete env.npm_config_prefix;
  if (env.npm_config_globalconfig === path.resolve(prefix, "etc/npmrc")) delete env.npm_config_globalconfig;
  if (env.npm_config_global_ignore_file === path.resolve(prefix, "etc/npmignore")) delete env.npm_config_global_ignore_file;
}
