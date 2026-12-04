import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CsvParser, SensorGpsReader } from '../processing/running/csv.js';
import { parseChunk, filenameTimeOrigin } from '../processing/running/probe-core.js';
import { prepareRunning } from '../processing/running/materialize.mjs';
import { hash, json } from '../processing/running/cache.mjs';
import { inventorySignature } from '../processing/running/sync-probe.js';
import { bundleRunningProduction } from '../scripts/build-running-gas-production.mjs';
import { productionFixture, prepare, start, until, prop, state, tick, put, replaceBytes, unchangedOriginals } from './helpers/running-production.mjs';

const ORIGIN = Date.UTC(2026, 0, 20, 0, 0, 0, 123);
const filename = (origin = ORIGIN) => `multi_${(origin / 1000).toFixed(6)}.csv`;
const elapsed = (large = false) => '# sensor:multi_record\r\ntime,latitude,longitude,other\r\n' + Array.from({ length: 70 }, (_, i) =>
  `${(i * 2 + .097).toFixed(3)},0,${i * .00002},"${large ? 'x'.repeat(18000) : '合成🌱'}"`).join('\r\n');
function absolute(text, origin = ORIGIN) {
  return text.replace(/^(\d+(?:\.\d+)?),/gm, (_, value) => new Date(origin + Math.round(Number(value) * 1000)).toISOString() + ',');
}
function full(text) {
  const parser = new CsvParser(), reader = new SensorGpsReader();
  parser.write(text, row => reader.row(row), true); return reader.finish();
}

test('elapsed multi-record CSV matches explicit UTC conversion across byte and restart boundaries', () => {
  const bytes = Buffer.from(elapsed()), expected = full(absolute(elapsed()));
  assert.equal(filenameTimeOrigin(filename()), ORIGIN);
  for (const size of [1, 7, 83, 1048576]) {
    let checkpoint;
    for (let at = 0; at < bytes.length; at += size) {
      checkpoint = parseChunk(checkpoint, bytes.subarray(at, at + size), at + size >= bytes.length, { sourceName: filename() });
      checkpoint = JSON.parse(JSON.stringify(checkpoint));
    }
    const { timeOrigin, ...actual } = checkpoint.finished;
    assert.equal(timeOrigin, ORIGIN); assert.deepEqual(actual, expected);
    assert.equal(actual.start, ORIGIN + 97); assert.equal(actual.end - actual.start, 138000);
  }
});

test('absolute CSV times win over filenames, including an old partially parsed checkpoint', () => {
  const bytes = Buffer.from(absolute(elapsed())), expected = full(bytes.toString());
  const otherName = filename(ORIGIN + 5 * 86400000);
  assert.deepEqual(parseChunk(null, bytes, true, { sourceName: otherName }).finished, expected);
  let checkpoint = parseChunk(null, bytes.subarray(0, 300));
  delete checkpoint.reader.relativeTimeOrigin; delete checkpoint.reader.timeFormat; delete checkpoint.reader.sensor;
  checkpoint = JSON.parse(JSON.stringify(checkpoint));
  assert.deepEqual(parseChunk(checkpoint, bytes.subarray(300), true, { sourceName: otherName }).finished, expected);
  // A legacy checkpoint already containing UTC rows cannot switch to seconds.
  const old = parseChunk(null, Buffer.from(absolute(elapsed()).split('\r\n').slice(0, 3).join('\r\n') + '\r\n'));
  delete old.reader.relativeTimeOrigin; delete old.reader.timeFormat;
  old.reader.sensor = 'multi_record';
  assert.throws(() => parseChunk(old, Buffer.from('2.097,0,.00002,x'), true, { sourceName: filename() }), /CSV_MIXED_TIME_FORMAT/);
});

test('fallback requires a recognized filename and export, and refuses ambiguous or changing clocks', () => {
  for (const name of [undefined, 'run.csv', 'multi_123.csv', 'multi_1768867200.csv.tmp', '../multi_1768867200.csv', 'multi_1e9.csv']) {
    assert.equal(filenameTimeOrigin(name), null);
    assert.throws(() => parseChunk(null, Buffer.from(elapsed()), true, { sourceName: name }), /CSV_START_TIME_REQUIRED/);
  }
  const read = text => parseChunk(null, Buffer.from(text), true, { sourceName: filename() });
  assert.throws(() => read(elapsed().replace('# sensor:multi_record', '# sensor:unknown')), /CSV_START_TIME_REQUIRED/);
  assert.throws(() => read(elapsed().replace('0.097,', '172801,')), /CSV_RELATIVE_TIME_INVALID/);
  assert.throws(() => read(elapsed().replace('2.097,', '2026-01-20T00:00:02.220Z,')), /CSV_MIXED_TIME_FORMAT/);
  assert.throws(() => read(elapsed().replace('0.097,', '12:00:00,')), /CSV_UTC_TIME_REQUIRED/);
  assert.throws(() => read(elapsed().replace('2.097,', '0.001,')), /CSV_TIME_ORDER/);
  const checkpoint = parseChunk(null, Buffer.from(elapsed()).subarray(0, 300), false, { sourceName: filename() });
  assert.throws(() => parseChunk(checkpoint, new Uint8Array(), false, { sourceName: filename(ORIGIN + 86400000) }), /CSV_TIME_ORIGIN_CHANGED/);
});

async function independent(f) {
  const { h, temp } = f, sources = [];
  for (const file of Object.values(state(h).committed)) {
    const path = join(temp, file.id + '.csv');
    const text = h.files.get(file.id).bytes.toString();
    await writeFile(path, text.startsWith('# sensor:multi_record') ? absolute(text, filenameTimeOrigin(file.name)) : text);
    let id = /^original-[0-2]$/.test(file.id) ? 'source-' + file.id.slice(-1) : null;
    if (!id) {
      const cache = join(temp, 'single-' + file.id);
      await prepareRunning({ sources: [{ id: 'single', path }], cache, output: cache + '-output' });
      id = JSON.parse(await readFile(join(cache, hash('single') + '.json'), 'utf8')).value.gpsHash;
    }
    sources.push({ id, path });
  }
  const result = await prepareRunning({ sources, cache: join(temp, 'full-cache'), output: join(temp, 'full-output') });
  assert.equal(state(h).catalogHash, hash(json(result.catalog)));
  for (const [path, value] of result.objects) {
    const id = state(h).artifacts[path.slice(8)];
    assert.deepEqual(JSON.parse(h.files.get(id).bytes), value);
  }
}

test('production resumes a large elapsed CSV, keeps old caches and publishes matching routes, summaries and exploration', async t => {
  let pause = false;
  const f = await productionFixture(t, { afterRequest({ path, options }) {
    if (pause && path === 'files/elapsed' && options.headers?.Range) { pause = false; f.h.advance(91000); }
  } });
  const { h, settings, baseline } = f; prepare(h); start(h);
  const root = prop(h, 'ROOT'), oldIndex = Buffer.from(h.files.get(root.catalog).bytes), before = prop(h, 'METRICS');
  const bytes = Buffer.from(elapsed(true)); put(h, 'elapsed', filename(), root.source, bytes, 'text/csv');
  tick(h); tick(h); pause = true; tick(h);
  assert.equal(state(h).job.offset, 1048576); assert.equal(state(h).job.parser.reader.timeFormat, 'relative');
  assert.equal(h.invoke('showMyPaceRunningReport').progress.normalizedSources, 0);
  assert.deepEqual(h.files.get(root.catalog).bytes, oldIndex);
  // Upgrade a generation using the pre-fallback signature: keep its parsed
  // work and publish once without a false "input changed" retry.
  const saved = state(h); delete saved.job.timeSignature;
  saved.job.observed = hash(json(inventorySignature(saved.inventory)));
  replaceBytes(h, root.state, Buffer.from(json(saved)));
  const logAt = h.logs.length;
  h.replaceCode(await bundleRunningProduction(settings)); until(h, ['WATCHING']);
  assert.equal(Object.keys(state(h).committed).length, 5);
  assert.equal(prop(h, 'METRICS').rawBytesRequested - (before.rawBytesRequested || 0), bytes.length);
  assert.equal(prop(h, 'METRICS').publications, before.publications + 1);
  assert(!h.logs.slice(logAt).some(log => log.status === 'INPUT_CHANGED_RETRY'));
  await independent(f); unchangedOriginals(h, baseline);
  assert.deepEqual(h.files.get('elapsed').bytes, bytes);
  const last = prop(h, 'METRICS').rawBytesRequested; tick(h);
  assert.equal(prop(h, 'METRICS').rawBytesRequested, last);
  assert(!/multi_|latitude|longitude/.test(JSON.stringify(h.logs.slice(-4))));
});

test('relative-time cache follows filename origins, whereas UTC renames still require no CSV reads', async t => {
  const f = await productionFixture(t), { h } = f; prepare(h); start(h);
  const root = prop(h, 'ROOT'), bytes = Buffer.from(elapsed());
  put(h, 'elapsed', filename(), root.source, bytes, 'text/csv'); tick(h); until(h, ['WATCHING']);
  const file = h.files.get('elapsed');
  const before = prop(h, 'METRICS').rawBytesRequested;
  file.meta.name = filename(ORIGIN + 86400000); file.meta.version = '2'; tick(h); until(h, ['WATCHING']);
  assert.equal(prop(h, 'METRICS').rawBytesRequested - before, bytes.length); await independent(f);
  const next = prop(h, 'METRICS').rawBytesRequested;
  file.meta.name = filename(); file.meta.version = '3'; tick(h); until(h, ['WATCHING']);
  assert.equal(prop(h, 'METRICS').rawBytesRequested, next); await independent(f);
  h.files.get('original-fourth').meta.name = filename(ORIGIN + 5 * 86400000);
  h.files.get('original-fourth').meta.version = '2'; tick(h); until(h, ['WATCHING']);
  assert.equal(prop(h, 'METRICS').rawBytesRequested, next);
});
