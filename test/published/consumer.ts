// A program that uses the package by its name, as a consumer does. Its
// tsconfig checks every declaration the package's types reach, as a
// consumer's compiler does by default.
import * as plexus from "@evref-bl/plexus";

export const surface: typeof plexus = plexus;
