/**
 * The codes `plexus mcp` refuses a call with. The package exports them, and
 * they are in a module of their own so that the package's types do not reach
 * the server's declarations.
 */
import { plexusErrorCodes } from "../errors.js";

/**
 * Every code but `_OTHER` that `plexus mcp` refuses a call with, which the
 * call's span records as `plexus.error.code`: a `PlexusError`'s, and its own
 * refusals of where a call goes.
 */
export const refusalCodes = [...plexusErrorCodes, "no-image-running", "several-images", "none-takes-calls"] as const;
