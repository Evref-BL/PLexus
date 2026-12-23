/**
 * Takes out of `env` the options that `npx` was started with and hands on as
 * variables: the images PLexus starts run in this environment. An `npm` that
 * Pharo code runs would take them for its own: with a location of `global`,
 * `npm install` installs for the whole machine and not into the project. A
 * prefix set for the user is kept: only `--prefix` sets it to the local one.
 */
export function leaveOutNpxOptions(env: NodeJS.ProcessEnv = process.env): void {
  if (env.npm_command !== "exec") return;
  delete env.npm_config_location;
  if (env.npm_config_prefix === env.npm_config_local_prefix) delete env.npm_config_prefix;
}
