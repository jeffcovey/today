/**
 * Extract the most recent update entry from now.md content.
 * now-updates plugin prepends newest entries and separates entries with ---.
 */
export function extractMostRecentNowEntry(content) {
  const trimmed = content?.trim();
  if (!trimmed) return null;

  const sections = trimmed
    .split('\n\n---\n\n')
    .map(section => section.trim())
    .filter(Boolean);

  if (sections.length === 0) return null;

  const updateSection = sections.find(section => /^##\s+Update:/m.test(section));
  return updateSection || sections[0];
}

/**
 * Summarize why a bin/today run by the now-updates plugin failed. Kept short
 * because it lands in the plugin's metadata.
 *
 * `error` is what execSync throws. Its own timeout is reported as such, not as
 * an outside kill. Otherwise the reason is taken from stderr: stack frames are
 * skipped, and the last line that names an error wins over a later line (an
 * uncaught throw prints `Error: ...` and then its stack). With no usable
 * stderr, the last error-looking line of stdout is used, and failing that the
 * signal or exit status.
 */
export function describeUpdateFailure(error, timeoutMs) {
  if (error?.code === 'ETIMEDOUT') {
    return `timed out after ${Math.round(timeoutMs / 1000)}s`;
  }
  const usableLines = text => String(text || '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !/^at\s/.test(l));
  const lastErrorLine = lines => [...lines].reverse().find(l => /error|failed/i.test(l));
  const lines = usableLines(error?.stderr);
  // bin/today passes the claude CLI's stdout on, and the CLI may print its
  // error there; only an error-looking stdout line counts, not update text
  const stdoutErrorLine = lines.length ? null : lastErrorLine(usableLines(error?.stdout));
  let detail = lastErrorLine(lines) || lines[lines.length - 1] || stdoutErrorLine
    || (error?.signal ? `killed by ${error.signal}` : `exit status ${error?.status ?? 'unknown'}`);
  if (detail.length > 200) detail = detail.slice(0, 197) + '...';
  return detail;
}
