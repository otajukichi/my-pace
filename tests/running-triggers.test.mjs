import test from 'node:test';
import assert from 'node:assert/strict';
import { productionFixture, prepare, start, until, prop, state, tick, PREFIX, TICK } from './helpers/running-production.mjs';

const WAKE = 'myPaceRunningWake';
const nativeError = () => Object.assign(Error('Temporary trigger exception private@example.com secret-drive-id'), { name: 'Exception' });
function triggerApi(h, hooks = {}) {
  const calls = { list: 0, create: 0, remove: 0 };
  const ScriptApp = {
    getScriptId: () => 'synthetic-probe-project', getOAuthToken: () => 'synthetic-not-a-token',
    getProjectTriggers() {
      calls.list++; hooks.list?.(calls);
      return h.triggers.map(item => ({ item, getHandlerFunction: () => item.handler }));
    },
    deleteTrigger(trigger) {
      calls.remove++; hooks.remove?.(trigger.item, calls);
      const at = h.triggers.indexOf(trigger.item); if (at >= 0) h.triggers.splice(at, 1);
      hooks.removed?.(trigger.item, calls);
    },
    newTrigger(handler) {
      return {
        timeBased() { return this; }, everyMinutes(minutes) { assert.equal(minutes, 5); return this; },
        after(delay) { this.delay = delay; return this; },
        create() {
          calls.create++; hooks.create?.(handler, calls);
          const item = { handler, ...(this.delay ? { delay: this.delay } : {}) }; h.triggers.push(item);
          hooks.created?.(handler, calls);
          return { item, getHandlerFunction: () => handler };
        },
      };
    },
  };
  return { calls, extra: { ScriptApp } };
}
const snapshot = h => ({ index: Buffer.from(h.files.get(prop(h, 'ROOT').catalog).bytes), units: Object.keys(state(h).units).sort(), bytes: prop(h, 'METRICS').rawBytesRequested || 0 });
function preserved(h, before) {
  assert.deepEqual(h.files.get(prop(h, 'ROOT').catalog).bytes, before.index);
  assert.deepEqual(Object.keys(state(h).units).sort(), before.units);
  assert.equal(prop(h, 'METRICS').rawBytesRequested || 0, before.bytes);
}
function invokeTick(h, api) { h.advance(300000); return h.invoke(TICK, api.extra); }

test('unchanged monitoring reads the trigger list once and never creates or deletes a timer', async t => {
  const { h } = await productionFixture(t); prepare(h); start(h);
  const before = snapshot(h), api = triggerApi(h); invokeTick(h, api);
  assert.equal(prop(h, 'STATUS'), 'WATCHING');
  assert.deepEqual(api.calls, { list: 1, create: 0, remove: 0 }); preserved(h, before);
});

test('a transient trigger-list failure keeps a confirmed periodic timer and recovers without reimporting', async t => {
  const { h } = await productionFixture(t); prepare(h); start(h); const before = snapshot(h);
  const api = triggerApi(h, { list(calls) { if (calls.list === 1) throw nativeError(); } }); invokeTick(h, api);
  assert.equal(prop(h, 'STATUS'), 'TRIGGER_RETRYABLE'); assert.equal(prop(h, 'ENABLED'), true);
  assert.equal(prop(h, 'TRIGGER_FAILURES'), 1); assert.equal(h.triggers.filter(item => item.handler === TICK).length, 1);
  const failure = prop(h, 'LAST_FAILURE'); assert.equal(failure.diagnostic.triggerOperation, 'list');
  assert.equal(failure.diagnostic.type, 'Exception'); assert(!/private@|secret-drive/.test(JSON.stringify(h.logs)));
  preserved(h, before); tick(h);
  assert.equal(prop(h, 'STATUS'), 'WATCHING'); assert.equal(prop(h, 'TRIGGER_FAILURES'), 0);
  assert.equal(prop(h, 'LAST_ERROR'), null); assert.deepEqual(prop(h, 'LAST_FAILURE'), failure); preserved(h, before);
});

test('a wake cleanup failure preserves the periodic trigger and succeeds on the next poll', async t => {
  const { h } = await productionFixture(t); prepare(h); start(h); const before = snapshot(h);
  h.triggers.push({ handler: WAKE });
  const api = triggerApi(h, { remove(item) { if (item.handler === WAKE) throw nativeError(); } }); invokeTick(h, api);
  assert.equal(prop(h, 'STATUS'), 'TRIGGER_RETRYABLE'); assert.equal(prop(h, 'LAST_FAILURE').diagnostic.triggerOperation, 'delete');
  assert(h.triggers.some(item => item.handler === TICK)); preserved(h, before);
  tick(h); assert.equal(prop(h, 'STATUS'), 'WATCHING'); assert(!h.triggers.some(item => item.handler === WAKE)); preserved(h, before);
});

test('three consecutive trigger failures stop instead of reporting endless automatic retry', async t => {
  const { h } = await productionFixture(t); prepare(h); start(h); const before = snapshot(h);
  for (let count = 1; count <= 3; count++) {
    const api = triggerApi(h, { list(calls) { if (calls.list === 1) throw nativeError(); } }); invokeTick(h, api);
    assert.equal(prop(h, 'TRIGGER_FAILURES'), count);
    assert.equal(prop(h, 'STATUS'), count < 3 ? 'TRIGGER_RETRYABLE' : 'TRIGGER_ERROR');
    assert.equal(prop(h, 'ENABLED'), count < 3);
  }
  assert(!h.triggers.some(item => [TICK, WAKE].includes(item.handler))); preserved(h, before);
  start(h); assert.equal(prop(h, 'STATUS'), 'WATCHING'); assert.equal(prop(h, 'TRIGGER_FAILURES'), 0); preserved(h, before);
});

test('manual start whose timer creation fails does not promise an unreserved automatic retry', async t => {
  const { h } = await productionFixture(t); prepare(h); const before = snapshot(h);
  const api = triggerApi(h, { create() { throw nativeError(); } }); h.invoke('startMyPaceRunningProduction', api.extra);
  assert.equal(prop(h, 'STATUS'), 'TRIGGER_ERROR'); assert.equal(prop(h, 'ENABLED'), false);
  assert.equal(prop(h, 'LAST_FAILURE').diagnostic.triggerOperation, 'create_periodic');
  assert(!h.triggers.some(item => item.handler === TICK)); assert.equal(prop(h, 'RUN_REQUESTED'), false); preserved(h, before);
});

test('a successful creation with a lost response is discovered without creating a duplicate timer', async t => {
  const { h } = await productionFixture(t); prepare(h);
  const api = triggerApi(h, { created() { throw nativeError(); } }); h.invoke('startMyPaceRunningProduction', api.extra);
  assert.equal(prop(h, 'STATUS'), 'TRIGGER_RETRYABLE'); assert.equal(api.calls.create, 1);
  assert.equal(h.triggers.filter(item => item.handler === TICK).length, 1);
  tick(h); until(h, ['WATCHING']);
  assert.equal(h.triggers.filter(item => item.handler === TICK).length, 1); assert.equal(prop(h, 'METRICS').rawBytesRequested || 0, 0);
});

test('failed budget-wake creation keeps the periodic fallback and the budget deadline', async t => {
  const { h } = await productionFixture(t); prepare(h); start(h); const before = snapshot(h);
  const budget = prop(h, 'BUDGET'), hour = Math.max(...Object.keys(budget.hours).map(Number)); budget.hours = { [hour]: 85 * 60000 };
  h.properties.set(PREFIX + 'BUDGET', JSON.stringify(budget));
  const api = triggerApi(h, { create(handler) { if (handler === WAKE) throw nativeError(); } }); invokeTick(h, api);
  const deadline = prop(h, 'NEXT_AT'); assert(deadline); assert.equal(prop(h, 'WAIT_REASON'), 'EXECUTION_BUDGET');
  assert.equal(prop(h, 'STATUS'), 'TRIGGER_RETRYABLE'); assert.equal(prop(h, 'ENABLED'), true);
  assert(h.triggers.some(item => item.handler === TICK)); assert.equal(api.calls.remove, 0); preserved(h, before);
  tick(h); assert.equal(prop(h, 'STATUS'), 'BUDGET_WAIT'); assert.equal(prop(h, 'NEXT_AT'), deadline);
  assert(h.triggers.some(item => item.handler === WAKE)); assert(!h.triggers.some(item => item.handler === TICK)); preserved(h, before);
  h.advance(26 * 3600000); h.invoke(WAKE); assert.equal(prop(h, 'STATUS'), 'WATCHING'); preserved(h, before);
});

test('failed stop cleanup retains the original diagnosis and a surviving timer cannot import', async t => {
  const { h } = await productionFixture(t); prepare(h); start(h); const before = snapshot(h);
  const failure = { code: 'PREVIOUS_FAILURE', diagnostic: { reason: 'APPLICATION_CODE' } };
  h.properties.set(PREFIX + 'LAST_FAILURE', JSON.stringify(failure));
  const api = triggerApi(h, { remove() { throw nativeError(); } }); h.invoke('stopMyPaceRunningProduction', api.extra);
  assert.equal(prop(h, 'STATUS'), 'STOPPED'); assert.equal(prop(h, 'ENABLED'), false);
  assert.deepEqual(prop(h, 'LAST_FAILURE'), failure); assert.equal(prop(h, 'TRIGGER_CLEANUP_ERROR').diagnostic.triggerOperation, 'delete');
  assert(h.triggers.some(item => item.handler === TICK)); const requests = h.requests.length; tick(h);
  assert.equal(h.requests.length, requests); assert.equal(prop(h, 'STATUS'), 'STOPPED'); preserved(h, before);
});

test('cleanup failure cannot replace a fatal folder guard with a trigger retry', async t => {
  const { h } = await productionFixture(t); prepare(h); start(h); const before = snapshot(h);
  h.files.get(prop(h, 'ROOT').source).meta.shared = true;
  const api = triggerApi(h, { remove() { throw nativeError(); } }); invokeTick(h, api);
  assert.equal(prop(h, 'STATUS'), 'OWNER_PRIVATE_REQUIRED'); assert.equal(prop(h, 'ENABLED'), false);
  assert.equal(prop(h, 'LAST_ERROR').code, 'OWNER_PRIVATE_REQUIRED'); assert.equal(prop(h, 'LAST_FAILURE').code, 'OWNER_PRIVATE_REQUIRED');
  assert.equal(prop(h, 'TRIGGER_CLEANUP_ERROR').diagnostic.triggerOperation, 'delete');
  const requests = h.requests.length; tick(h); assert.equal(h.requests.length, requests); preserved(h, before);
});
