/** The oldest Pharo whose major version MCP loads on. */
const oldestPharo = 9;

/**
 * Why PLexus cannot run an image of this Pharo version, `80` for 8.0, and
 * these bits: undefined when it can, or when neither is known.
 */
export function cannotRun(image: { version?: string; bits?: string }): string | undefined {
  if (image.bits === "32") {
    return "it is a 32-bit image, which PLexus does not run";
  }
  const major = image.version === undefined ? undefined : Number(image.version.slice(0, -1));
  return major !== undefined && major < oldestPharo
    ? `it is Pharo ${major}.${image.version!.slice(-1)}, and MCP loads on Pharo ${oldestPharo} and later`
    : undefined;
}
