/** Include each line terminator, matching the renderer block comparison contract. */
export function blockBytes(lines: readonly string[]): number {
  return lines.reduce((total, line) => total + Buffer.byteLength(line, "utf8") + 1, 0);
}
