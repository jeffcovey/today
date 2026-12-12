// Pieces of the tomorrow-suggestions prompt, kept out of read.js (which runs
// on import) so they can be tested.

/** A task's stage in the same form as the day's tag, e.g. "#stage/back-stage". */
export function stageTag(stage) {
  if (!stage) return '';
  const value = String(stage);
  return value.startsWith('#') ? value : `#stage/${value}`;
}

/** One line for a recently completed task. */
export function formatCompletedTask(row) {
  const done = row.completed_at ? ` (done ${String(row.completed_at).slice(0, 10)})` : '';
  return `- [x] ${row.title}${done}`;
}

/** Rules that keep the suggestions to facts in the data, the plan date, and the day's stage. */
export function groundRules({ planDate, stageInfo }) {
  return `   Ground rules:
   - State only facts that appear in the data above. Don't infer a room's condition, a guest's movements or a deadline that the data doesn't state.
   - Room bookings are listed as arrival date → checkout date. Decide who arrives or checks out on ${planDate} by comparing those dates with ${planDate}, not from a calendar event's title. Labels such as "arrives today" in the hosting context refer to the day the context was generated, not to ${planDate}.
   - Weekly, monthly and quarterly goals are not tasks. Before suggesting one, look for its task in the lists above:
     - If it's under Recently Completed Tasks and no open copy of it is listed, it's done: don't suggest it.
     - If its open task has a stage tag other than ${stageInfo.tag}, leave it for a day of that stage unless it's due by ${planDate}. A task with no stage tag can go on any day.
     - If neither list has a matching task, you can't tell whether it's done. Suggest it only if it fits a ${stageInfo.name} day, and phrase it as checking on the goal, not as doing it.`;
}
