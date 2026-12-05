import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..", "..");
const manifests = [
  "package.json",
  "packages/plexus/package.json",
];

/** What installing the package installs: its dependencies, optional ones included. */
function installedWith(file) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
  return { ...manifest.dependencies, ...manifest.optionalDependencies };
}

test("every dependency an install brings is pinned to one released version", () => {
  // Nothing publishes a lockfile, and the documented install is npx, so a
  // range is resolved fresh on every user's machine: a release of any
  // dependency would reach them with no release of PLexus.
  for (const file of manifests) {
    for (const [name, range] of Object.entries(installedWith(file))) {
      assert.match(
        range,
        /^\d+\.\d+\.\d+$/,
        `${file} depends on ${name} through the range ${range}; pin one released version.`,
      );
    }
  }
});
