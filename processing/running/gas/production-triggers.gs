// Share one trigger snapshot per invocation. Ordinary polling only reads it;
// it neither creates a new timer nor tries to remove a nonexistent wake-up.
function prTriggerCall(operation, call) {
  try { return call(); }
  catch (error) {
    // Only failures at the external ScriptApp boundary are eligible for retry.
    // Programming errors still follow the normal fatal-error path.
    if (['TypeError', 'ReferenceError', 'SyntaxError', 'RangeError'].includes(error?.name)) throw error;
    throw Object.assign(Error('TRIGGER_SERVICE_ERROR'), { cause: error, triggerOperation: operation });
  }
}
function prTriggers() {
  if (!pr.triggers) {
    const triggers = prTriggerCall('list', () => ScriptApp.getProjectTriggers());
    pr.triggers = triggers.map(trigger => ({ trigger, handler: prTriggerCall('inspect', () => trigger.getHandlerFunction()) }));
  }
  return pr.triggers;
}
function prRemoveTrigger(item) {
  // An exception can follow a successful remote deletion. A later recovery
  // must list again rather than trusting the snapshot from before the call.
  pr.triggers = null;
  prTriggerCall('delete', () => ScriptApp.deleteTrigger(item.trigger));
}
function prDeleteTriggers(...handlers) {
  const targets = prTriggers().filter(item => handlers.includes(item.handler));
  for (const item of targets) prRemoveTrigger(item);
}
function prStopTriggers() {
  // The caller disables the worker first. Even if cleanup fails, remaining
  // timers cannot import data, and the original failure remains available.
  try { prDeleteTriggers(PR_TICK, PR_WAKE); prSet('TRIGGER_CLEANUP_ERROR', null); }
  catch (error) { prSet('TRIGGER_CLEANUP_ERROR', prFailure(error, prErrorCode(error))); }
}
function prSchedule() {
  const existing = prTriggers();
  if (!existing.some(item => item.handler === PR_TICK)) {
    pr.triggers = null;
    prTriggerCall('create_periodic', () => ScriptApp.newTrigger(PR_TICK).timeBased().everyMinutes(5).create());
  }
  for (const item of existing.filter(item => item.handler === PR_WAKE)) prRemoveTrigger(item);
  if (prGet('NEXT_AT') !== null) prSet('NEXT_AT', null);
}
function prSleepUntil(time) {
  const existing = prTriggers();
  // Create first: a failed creation must leave the periodic fallback alive.
  // A running one-shot may still be listed, so it must be replaced, not reused.
  pr.triggers = null;
  prTriggerCall('create_wake', () => ScriptApp.newTrigger(PR_WAKE).timeBased().after(Math.max(60000, time - Date.now())).create());
  for (const item of existing.filter(item => [PR_WAKE, PR_TICK].includes(item.handler))) prRemoveTrigger(item);
}
function prCanRetryTrigger() {
  // A wake-up may already be executing/consumed. Only an observed periodic
  // trigger supports the UI's promise that another attempt will happen.
  // Re-listing also handles a create/delete whose response was lost.
  pr.triggers = null;
  try { return prTriggers().some(item => item.handler === PR_TICK); }
  catch { return false; }
}
