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
 * an outside kill. Otherwise the reason is, in order: the last stderr line
 * that names an error (an uncaught throw prints `Error: ...` and then its
 * stack, whose frames are skipped); the last stdout line that starts like an
 * error report (`Error:`, `API Error:`, `ERROR:`); the last stderr line; and
 * failing those the signal or exit status. stdout is held to the stricter test
 * because it carries the generated update text itself.
 */
export function describeUpdateFailure(error, timeoutMs) {
  if (error?.code === 'ETIMEDOUT') {
    return `timed out after ${Math.round(timeoutMs / 1000)}s`;
  }
  const usableLines = text => String(text || '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !/^at\s/.test(l));
  const lastMatch = (lines, pattern) => [...lines].reverse().find(l => pattern.test(l));
  const lines = usableLines(error?.stderr);
  // bin/today passes the claude CLI's stdout on, and the CLI may print its
  // error there; only a line that starts like an error report counts
  const stdoutErrorLine = lastMatch(usableLines(error?.stdout), /^(?:API Error|Error|ERROR)(?: \[[^\]]+\])?:/);
  let detail = lastMatch(lines, /error|failed/i) || stdoutErrorLine || lines[lines.length - 1]
    || (error?.signal ? `killed by ${error.signal}` : `exit status ${error?.status ?? 'unknown'}`);
  if (detail.length > 200) detail = detail.slice(0, 197) + '...';
  return detail;
}
