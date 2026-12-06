/**
 * Shared pieces of the AI stage and priority tagging that markdown-tasks runs
 * during sync (`classify-stages`, `add-priority` in plugins/markdown-tasks/write.js).
 * Kept apart from the plugin script so they can be tested without spawning it.
 */

export const VALID_STAGES = ['front-stage', 'back-stage', 'off-stage'];

// Each batch gets as long as the old `claude --print` call did.
export const AI_BATCH_TIMEOUT_MS = 60 * 1000;

// A local Ollama may load the model into memory on the first call and then
// write the whole 20-item reply on a CPU, which can take longer than a minute.
export const OLLAMA_BATCH_TIMEOUT_MS = 3 * 60 * 1000;

/**
 * Longest time one batch may take with this provider.
 * @param {string} providerName
 * @returns {number}
 */
export function batchTimeoutMs(providerName) {
  return providerName === 'ollama' ? OLLAMA_BATCH_TIMEOUT_MS : AI_BATCH_TIMEOUT_MS;
}

// Total AI time for one write command. Plugin commands are killed after
// PLUGIN_COMMAND_TIMEOUT_MS (8 minutes, src/plugin-loader.js), so stop
// starting batches well before that; the tasks left over stay untagged and
// are picked up by the next sync.
export const AI_RUN_BUDGET_MS = 5 * 60 * 1000;

/**
 * Time the next batch may take, or 0 when the run's budget is spent.
 * @param {number} deadline - Date.now()-based time the AI work must end by
 * @param {number} [now]
 * @param {number} [perBatchMs] - the provider's batch limit (batchTimeoutMs)
 * @returns {number}
 */
export function nextBatchTimeoutMs(deadline, now = Date.now(), perBatchMs = AI_BATCH_TIMEOUT_MS) {
  const remaining = deadline - now;
  if (remaining < 1000) return 0;
  return Math.min(perBatchMs, remaining);
}

/**
 * The result of a tagging run's AI batches, so failures are not silent.
 * Every batch error is logged to stderr. When every batch that was sent
 * failed (a timeout, a missing model, a bad key), the run is a failure:
 * nothing was tagged, and the same tasks would be sent again next sync.
 * @param {object} args
 * @param {string} args.action - 'classify-stages' or 'add-priority'
 * @param {string} args.providerName
 * @param {number} args.attempted - batches sent to the provider
 * @param {Array<string>} args.errors - one message per failed batch
 * @returns {{success: boolean, ai_failed_batches: number, error?: string}}
 */
export function summarizeBatches({ action, providerName, attempted, errors }) {
  const summary = { success: true, ai_failed_batches: errors.length };
  if (attempted > 0 && errors.length === attempted) {
    summary.success = false;
    summary.error = `AI provider "${providerName}" failed every ${action} batch (${attempted}); ` +
      `nothing was tagged. First error: ${errors[0]}`;
  }
  return summary;
}

/**
 * Log one failed batch to stderr and return its message.
 * @param {string} action
 * @param {Error|unknown} err
 * @returns {string}
 */
export function reportBatchError(action, err) {
  let message = (err && err.message) || String(err);
  // The SDK's message is often just the HTTP status ("Not Found"); the
  // provider's body says why (Ollama: the model is not pulled)
  if (typeof err?.responseBody === 'string' && err.responseBody.trim()) {
    message += ` (${err.responseBody.trim().slice(0, 200)})`;
  }
  console.error(`[markdown-tasks] ${action}: AI batch failed: ${message}`);
  return message;
}

export const VALID_PRIORITIES = ['🔺', '⏫', '🔼', '🔽', '⏬'];

// Message for a batch whose reply gave nothing to write, so it counts as failed
export const NO_USABLE_REPLY = 'no usable JSON in reply';

/**
 * Pull `{index, [field]}` entries out of a model's reply, keeping only those
 * that name a task in the batch (an integer index, or a string of digits such
 * as `"0"`, which small models sometimes write) and an allowed value. Anything
 * else is dropped, and only the first entry for an index is kept.
 * @param {string} reply
 * @param {number} batchLength
 * @param {string} field
 * @param {Array<string>} allowed
 * @returns {Array<object>}
 */
function parseTagReply(reply, batchLength, field, allowed) {
  const jsonMatch = (typeof reply === 'string' ? reply : '').match(/\[[\s\S]*\]/);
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
    const index = typeof cls.index === 'string' && /^\d+$/.test(cls.index)
      ? Number(cls.index)
      : cls.index;
    const value = cls[field];
    if (!Number.isInteger(index) || index < 0 || index >= batchLength) continue;
    if (!allowed.includes(value)) continue;
    if (seen.has(index)) continue;
    seen.add(index);
    out.push({ index, [field]: value });
  }
  return out;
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
  return parseTagReply(reply, batchLength, 'stage', VALID_STAGES);
}

/**
 * Pull the priority emojis out of a model's reply, keeping only entries that
 * name a task in the batch and one of the five priority emojis.
 * @param {string} reply
 * @param {number} batchLength
 * @returns {Array<{index: number, priority: string}>}
 */
export function parsePriorityReply(reply, batchLength) {
  return parseTagReply(reply, batchLength, 'priority', VALID_PRIORITIES);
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
