/**
 * `key=value` lines, as Pharo writes them with a bare cr and Node with lf.
 * Blank lines and `#` comments say nothing. A line with no key before an `=`
 * is skipped, or given to `invalid`, which a reader that refuses such a line
 * throws from.
 */
export function parseProperties(text: string, invalid?: (line: string) => void): Record<string, string> {
  const properties: Record<string, string> = {};
  for (const rawLine of text.split(/\r\n|\n|\r/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const separator = line.indexOf("=");
    if (separator <= 0) {
      invalid?.(rawLine);
      continue;
    }
    properties[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  return properties;
}
