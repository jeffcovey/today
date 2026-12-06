/**
 * Why a now-updates run of bin/today failed, as one line for the sync
 * message. Kept apart from read.js, which runs on import, so it can be tested.
 *
 * In order: a timeout (whatever was printed before it); else the last stderr
 * line that starts like an error report ("Error:", "ERROR:", "API Error:",
 * "TypeError:" and the like, optionally with a "[CODE]" before the colon);
 * else the last stdout line that starts like one, since a stray stderr line
 * that merely mentions an error or a failure must not hide the claude CLI's
 * reason; else the last stderr line mentioning "error" or "failed"; else the
 * last stderr line; else how bin/today ended. Stack frames are skipped
 * throughout, so a stack or Node's closing "Node.js v22..." line doesn't
 * stand in for the error.
 * Never err.message, which repeats the whole command line, instructions
 * included.
 *
 * @param {Error & {code?: string, signal?: string, status?: number, stderr?: string, stdout?: string}} err
 * @param {number} timeoutMs the execSync timeout bin/today ran under
 * @returns {string}
 */
export function describeFailure(err, timeoutMs) {
  if (err?.code === 'ETIMEDOUT') {
    return `bin/today timed out after ${Math.round(timeoutMs / 1000)}s`;
  }
  const usableLines = text => String(text || '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !/^at\s/.test(line));
  const isErrorReport = line => /^(?:(?:API |[A-Z][A-Za-z]*)?Error|ERROR)(?: \[[^\]]+\])?:/.test(line);
  const lines = usableLines(err?.stderr);
  // bin/today passes the claude CLI's stdout on, and the CLI may print its
  // error there; only a line that starts like an error report counts, not
  // update text that happens to mention an error
  const stdoutErrorLine = usableLines(err?.stdout).findLast(isErrorReport);
  let detail = lines.findLast(isErrorReport)
    || stdoutErrorLine
    || lines.findLast(line => /error|failed/i.test(line))
    || lines.at(-1);
  if (!detail) {
    if (err?.signal) return `bin/today was stopped (${err.signal})`;
    if (typeof err?.status === 'number') return `bin/today exited with status ${err.status}`;
    return 'bin/today failed';
  }
  if (detail.length > 200) detail = detail.slice(0, 197) + '...';
  return detail;
}
