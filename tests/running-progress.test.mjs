import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import * as sync from '../processing/running/sync-probe.js';
import { productionFixture, prepare, start, until, prop, state, tick, put, csv, PREFIX } from './helpers/running-production.mjs';

const code = await readFile(new URL('../processing/running/gas/production-status.gs', import.meta.url), 'utf8');
const key = file => sync.contentStamp(file);
const meta = (id, digest = 'a') => ({ id, size: '10', md5Checksum: digest.repeat(32) });
function summarize(s, normalKey = key) {
  const context = vm.createContext({ state: s, prInventoryDiff: sync.inventoryDiff, prCachedNormalKey: normalKey });
  new vm.Script(code).runInContext(context);
  return JSON.parse(JSON.stringify(new vm.Script('prImportSummary(state)').runInContext(context)));
}

test('progress counts fully converted pending content, including cache reuse, not partial reads or old versions', () => {
  const old = meta('existing'), changed = meta('existing', 'b'), duplicate = meta('added', 'b');
  const s = { phase: 'watch', committed: { existing: old }, inventory: { existing: changed, added: duplicate },
    units: { [key(old)]: 0 }, job: { files: { existing: changed, added: duplicate }, parser: { finished: {} }, offset: 10 } };
  assert.deepEqual(summarize(s), { sources: 2, sourceBytes: 20, pendingSources: 2, progress: { normalizedSources: 0, batchSources: 2 } });
  s.units[key(changed)] = 0; // Page zero is a valid persisted cache location.
  assert.deepEqual(summarize(s).progress, { normalizedSources: 2, batchSources: 2 });
  s.committed = { ...s.inventory }; s.job = null;
  assert.deepEqual(summarize(s).progress, { normalizedSources: 0, batchSources: 0 });
});

test('progress and totals share the latest complete inventory, even before processing state counters catch up', () => {
  const first = meta('first'), second = meta('second', 'b');
  const s = { phase: 'watch', sourceCount: 1, pending: 1, committed: {}, inventory: { first, second },
    units: { [key(first)]: 0 }, job: { files: { first } } };
  assert.deepEqual(summarize(s), { sources: 2, sourceBytes: 20, pendingSources: 2, progress: { normalizedSources: 1, batchSources: 1 } });
  assert.equal(s.sourceCount, 1); assert.equal(s.pending, 1); // Telemetry never edits the checkpoint.
  s.committed = { first }; s.inventory = {}; s.job = { files: {} };
  assert.deepEqual(summarize(s), { sources: 0, sourceBytes: 0, pendingSources: 0, progress: { normalizedSources: 0, batchSources: 0 } });
});

test('missing state and telemetry errors are unknown progress rather than zero or a failed import', () => {
  assert.equal(summarize({ phase: 'watch' }), null);
  assert.equal(summarize({ phase: 'seed', inventory: {} }), null);
  assert.equal(summarize({ phase: 'watch', committed: {}, inventory: { a: meta('a') }, units: {} }, () => { throw Error('native failure'); }), null);
});

test('conversion progress reaches the status and report before publication and survives a budget wait without extra CSV reads', async t => {
  let slowSecond = false, pauseObjects = false;
  const { h } = await productionFixture(t, { afterRequest({ path, method, options }) {
    if (slowSecond && path === 'files/new-b' && options.headers?.Range) h.advance(91000);
    if (pauseObjects && method === 'patch' && path === 'files/' + prop(h, 'ROOT')?.state && state(h).job?.phase === 'objects') {
      pauseObjects = false; h.advance(91000);
    }
  } });
  prepare(h); start(h);
  const root = prop(h, 'ROOT'), initialIndex = Buffer.from(h.files.get(root.catalog).bytes), before = prop(h, 'METRICS');
  const a = Buffer.from(csv(20)), b = Buffer.from(csv(21, true));
  put(h, 'new-a', 'new-a.csv', root.source, a, 'text/csv');
  put(h, 'new-b', 'new-b.csv', root.source, b, 'text/csv');
  tick(h); tick(h); slowSecond = true; tick(h);
  let report = h.invoke('showMyPaceRunningReport');
  assert.equal(report.workPhase, 'normalize');
  assert.equal(report.pendingSources, 2); assert.equal(report.importedSources, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(report.progress)), { normalizedSources: 1, batchSources: 2 });
  assert.deepEqual(h.files.get(root.catalog).bytes, initialIndex);
  slowSecond = false; pauseObjects = true; tick(h);
  report = h.invoke('showMyPaceRunningReport');
  assert.equal(report.workPhase, 'objects'); assert.equal(report.progress.normalizedSources, 2);
  const status = () => JSON.parse(h.files.get(root.status).bytes);
  assert.equal(status().phase, 'objects'); assert.equal(status().progress.normalizedSources, 2);
  assert.deepEqual(h.files.get(root.catalog).bytes, initialIndex);
  assert(!/new-a|new-b|latitude|longitude/.test(JSON.stringify(status())));
  const budget = prop(h, 'BUDGET'), hour = Math.max(...Object.keys(budget.hours).map(Number));
  budget.hours = { [hour]: 85 * 60000 }; h.properties.set(PREFIX + 'BUDGET', JSON.stringify(budget));
  tick(h); assert.equal(prop(h, 'STATUS'), 'BUDGET_WAIT');
  assert.equal(status().progress.normalizedSources, 2); assert.equal(status().pendingSources, 2);
  const requests = h.requests.length, properties = [...h.properties];
  h.invoke('showMyPaceRunningReport'); assert.equal(h.requests.length, requests); assert.deepEqual([...h.properties], properties);
  h.advance(26 * 3600000); h.invoke('myPaceRunningWake'); until(h, ['WATCHING']);
  report = h.invoke('showMyPaceRunningReport');
  assert.equal(report.importedSources, 6); assert.equal(report.pendingSources, 0); assert.equal(report.progress.normalizedSources, 0);
  assert.equal(report.publications, before.publications + 1); // Two inputs still publish together.
  assert.equal(report.rawBytesRequested - (before.rawBytesRequested || 0), a.length + b.length);
});
