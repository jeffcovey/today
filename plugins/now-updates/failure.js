/**
 * Why a now-updates run of bin/today failed, as one line for the sync
 * message. Kept apart from read.js, which runs on import, so it can be tested.
 *
 * In order: a timeout (whatever was printed before it); else the last
 * error-looking stderr line, skipping stack frames, so a stack or Node's
 * closing "Node.js v22..." line doesn't stand in for the error; else the last
 * stderr line; else an error-looking stdout line; else how bin/today ended.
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
  const lastErrorLine = lines => lines.findLast(line => /error|failed/i.test(line));
  const lines = usableLines(err?.stderr);
  // bin/today passes the claude CLI's stdout on, and the CLI may print its
  // error there; only an error-looking stdout line counts, not update text
  const stdoutErrorLine = lines.length ? undefined : lastErrorLine(usableLines(err?.stdout));
  let detail = lastErrorLine(lines) || lines.at(-1) || stdoutErrorLine;
  if (!detail) {
    if (err?.signal) return `bin/today was stopped (${err.signal})`;
    if (typeof err?.status === 'number') return `bin/today exited with status ${err.status}`;
    return 'bin/today failed';
  }
  if (detail.length > 200) detail = detail.slice(0, 197) + '...';
  return detail;
}
