/**
 * What came of the tool calls in an AI SDK run, including the ones that failed
 * or never ran. The SDK reports those apart from ordinary results, or not at
 * all: a call whose input it can't use becomes a `tool-error`, and when a step
 * ends at the output limit it runs none of that step's calls. A chat that only
 * looks at results would leave the user waiting for something that didn't happen.
 *
 * Here such calls get the `{ success: false, error }` that our own tools return.
 */

const CUT_OFF = 'The AI reached its output limit before it finished this, so it was not done. Try asking for it in smaller parts.';
const NOT_RUN = 'The AI stopped before this was run, so it was not done.';
const MAX_ERROR_LENGTH = 300;

const failed = error => ({ success: false, error });

// Without half an emoji at the cut
const shorten = (text, length) => (text.length > length ? `${text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '')}…` : text);

// Text as Markdown code. Its fence has to be longer than any backticks inside.
function codeSpan(text) {
  const oneLine = text.trim().replace(/\s*[\r\n]+\s*/g, ' ');
  const longest = Math.max(0, ...(oneLine.match(/`+/g) || []).map(run => run.length));
  const fence = '`'.repeat(longest + 1);
  return longest ? `${fence} ${oneLine} ${fence}` : `${fence}${oneLine}${fence}`;
}

// The SDK's message for an input that it can't use holds the whole input, such
// as the text of a file, and gives the reason after it.
function errorText(error) {
  const text = String(error?.message || error || 'Tool execution failed').trim();
  if (text.length <= MAX_ERROR_LENGTH) return text;
  const reason = text.lastIndexOf('Error message:');
  return reason > 0 ? `${shorten(text.slice(0, reason), 80)} ${shorten(text.slice(reason), MAX_ERROR_LENGTH)}` : shorten(text, MAX_ERROR_LENGTH);
}

/** Whether a run should stop: a step that was cut off would only be cut off again. */
export const lastStepWasCutOff = ({ steps }) => steps.at(-1)?.finishReason === 'length';

/**
 * The failed calls of a finished step, as tool results.
 * @param {{content?: Array, finishReason?: string}} step
 */
export function failedToolResults({ content = [], finishReason }) {
  const answered = new Set(content.filter(part => part.type === 'tool-result').map(part => part.toolCallId));
  const errors = new Map(content.filter(part => part.type === 'tool-error').map(part => [part.toolCallId, part.error]));
  return content
    .filter(part => part.type === 'tool-call' && !answered.has(part.toolCallId))
    .map(({ toolCallId, toolName, input }) => {
      let error = NOT_RUN;
      if (finishReason === 'length') error = CUT_OFF;
      else if (errors.has(toolCallId)) error = errorText(errors.get(toolCallId));
      return { type: 'tool-result', toolCallId, toolName, input, output: failed(error) };
    });
}

/**
 * The parts of a run's fullStream, with a failed `tool-result` for each call of
 * a step that has no other, before that step's `finish-step`. It takes the
 * place of a `tool-error`.
 */
export async function* withFailedToolResults(fullStream) {
  let content = [];
  for await (const part of fullStream) {
    if (part.type === 'finish-step') {
      yield* failedToolResults({ content, finishReason: part.finishReason });
      content = [];
    }
    if (part.type === 'tool-call' || part.type === 'tool-result' || part.type === 'tool-error') content.push(part);
    if (part.type !== 'tool-error') yield part;
  }
}

/**
 * One line for each result of a chat tool, for a reply that doesn't say what was done.
 * @param {Array<{toolName: string, result: object, input?: object}>} toolResults -
 *   with the input, a command that failed is named
 */
export function summarizeToolResults(toolResults) {
  const lines = [];
  for (const { toolName, result, input } of toolResults) {
    if (toolName === 'run_command') {
      if (result?.success) {
        const cleanOutput = (result.output || '').trim();
        if (cleanOutput) lines.push(`✓ ${cleanOutput}`);
      } else {
        const errorMsg = (result?.stderr || result?.error || 'Command failed').trim();
        const { command, args } = input || {};
        // An input that the tool refused can hold anything
        const attempted = [command, args].filter(text => text && typeof text === 'string').join(' ');
        lines.push(typeof command === 'string' && command.trim()
          ? `✗ Failed: ${codeSpan(shorten(attempted, MAX_ERROR_LENGTH))}\n   ${errorMsg}`
          : `✗ Failed: ${errorMsg}`);
      }
    } else if (toolName === 'query_database') {
      lines.push(result?.success
        ? `✓ Query returned ${result.rowCount} results`
        : `✗ Query error: ${result?.error || 'Unknown error'}`);
    } else if (Object.hasOwn(FILE_TOOLS, toolName)) {
      const { done, what } = FILE_TOOLS[toolName];
      lines.push(result?.success
        ? `✓ ${result.message || done}`
        : `✗ ${what} failed: ${result?.error || 'Unknown error'}`);
    } else if (!result?.success) {
      // Such as a tool that the model made up
      lines.push(`✗ ${toolName} failed: ${result?.error || 'Unknown error'}`);
    }
  }
  return lines.join('\n\n');
}

const FILE_TOOLS = {
  edit_file: { done: 'File updated', what: 'Edit' },
  create_file: { done: 'File created', what: 'Create' },
  delete_file: { done: 'Deleted', what: 'Delete' },
};
