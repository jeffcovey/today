/**
 * Shared pieces of the AI stage and priority tagging that markdown-tasks runs
 * during sync (`classify-stages`, `add-priority` in plugins/markdown-tasks/write.js).
 * Kept apart from the plugin script so they can be tested without spawning it.
 */

export const VALID_STAGES = ['front-stage', 'back-stage', 'off-stage'];

// Each batch gets as long as the old `claude --print` call did.
export const AI_BATCH_TIMEOUT_MS = 60 * 1000;

// Total AI time for one write command. Plugin commands are killed after
// PLUGIN_COMMAND_TIMEOUT_MS (8 minutes, src/plugin-loader.js), so stop
// starting batches well before that; the tasks left over stay untagged and
// are picked up by the next sync.
export const AI_RUN_BUDGET_MS = 5 * 60 * 1000;

/**
 * Time the next batch may take, or 0 when the run's budget is spent.
 * @param {number} deadline - Date.now()-based time the AI work must end by
 * @param {number} [now]
 * @returns {number}
 */
export function nextBatchTimeoutMs(deadline, now = Date.now()) {
  const remaining = deadline - now;
  if (remaining < 1000) return 0;
  return Math.min(AI_BATCH_TIMEOUT_MS, remaining);
}

/**
 * Pull the stage classifications out of a model's reply, keeping only entries
 * that name a task in the batch and one of the three stages. Anything else is
 * dropped, so the task stays untagged and is tried again next sync instead of
 * getting a tag like `#stage/undefined` that marks it classified for good.
 * @param {string} reply
 * @param {number} batchLength
 * @returns {Array<{index: number, stage: string}>}
 */
export function parseStageReply(reply, batchLength) {
  const jsonMatch = (reply || '').match(/\[[\s\S]*\]/);
  if (!jsonMatch) return [];
  let parsed;
  try {
    parsed = JSON.parse(jsonMatch[0]);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const seen = new Set();
  const out = [];
  for (const cls of parsed) {
    if (!cls || typeof cls !== 'object') continue;
    const { index, stage } = cls;
    if (!Number.isInteger(index) || index < 0 || index >= batchLength) continue;
    if (!VALID_STAGES.includes(stage)) continue;
    if (seen.has(index)) continue;
    seen.add(index);
    out.push({ index, stage });
  }
  return out;
}

/**
 * How a tagging run should proceed.
 *  - 'ai': the provider answers; tag with it.
 *  - 'keywords': no AI is set up (AI turned off, no `claude` binary, no API
 *    key); tag by keywords, as before per-feature providers.
 *  - 'skip': the provider is set up but did not answer (a local Ollama that is
 *    down or slow). Keyword tags written now would be permanent, so tag
 *    nothing and let the next sync try again.
 * @param {object} args
 * @param {boolean} args.useAI
 * @param {string} args.providerName - the provider the feature resolves to
 * @param {boolean} args.available - result of isAIAvailable for that provider
 * @returns {'ai'|'keywords'|'skip'}
 */
export function taggingMode({ useAI, providerName, available }) {
  if (!useAI) return 'keywords';
  if (available) return 'ai';
  return providerName === 'ollama' ? 'skip' : 'keywords';
}
