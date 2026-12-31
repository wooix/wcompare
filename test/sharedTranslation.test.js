const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSharedTranslations } = require('../src/main/sharedTranslation');

const tick = () => new Promise(resolve => setImmediate(resolve));
function controlled() {
  const runs = [];
  const run = job => new Promise((resolve, reject) => {
    runs.push({ ...job, resolve, reject });
    job.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
  });
  return { runs, run };
}

test('requests for the same output share one translation, in either order', async () => {
  const shared = createSharedTranslations();
  const { runs, run } = controlled();
  const seen = [];
  const compare = shared.request('/a.ko.pdf', run);
  await tick();
  runs[0].onProgress({ done: 2 });
  const interpret = shared.request('/a.ko.pdf', run, { onProgress: detail => seen.push(detail.done) });
  const other = shared.request('/b.ko.pdf', run);
  await tick();
  runs[0].onProgress({ done: 3 });
  assert.equal(runs.length, 2); // a 하나, b 하나
  assert.deepEqual(seen, [2, 3]); // 늦게 합류해도 지금까지의 진행부터 받는다
  runs[0].resolve('done');
  runs[1].resolve('other');
  assert.deepEqual(await Promise.all([compare, interpret, other]), ['done', 'done', 'other']);
  assert.equal(shared.size, 0);
});

test('cancelling one request keeps the translation for the others', async () => {
  const shared = createSharedTranslations();
  const { runs, run } = controlled();
  const first = new AbortController();
  const cancelled = assert.rejects(shared.request('/a', run, { signal: first.signal }), /취소/);
  const waiting = shared.request('/a', run);
  await tick();
  first.abort();
  await cancelled;
  assert.equal(runs[0].signal.aborted, false);
  runs[0].resolve('kept');
  assert.equal(await waiting, 'kept');
});

test('the last cancellation stops the translation and a new request starts afresh after it', async () => {
  const shared = createSharedTranslations();
  const { runs, run } = controlled();
  const controller = new AbortController();
  const cancelled = assert.rejects(shared.request('/a', run, { signal: controller.signal }), /취소/);
  await tick();
  controller.abort();
  const next = shared.request('/a', run);
  await cancelled;
  assert.equal(runs[0].signal.aborted, true);
  while (runs.length < 2) await tick();
  runs[1].resolve('second');
  assert.equal(await next, 'second');
});

test('a failure reaches every waiting request and is not remembered', async () => {
  const shared = createSharedTranslations();
  const { runs, run } = controlled();
  const both = [shared.request('/a', run), shared.request('/a', run)].map(request => assert.rejects(request, /engine/));
  await tick();
  runs[0].reject(new Error('engine failed'));
  await Promise.all(both);
  assert.equal(shared.active('/a'), false);
  const retry = shared.request('/a', run);
  await tick();
  runs[1].resolve('ok');
  assert.equal(await retry, 'ok');
});

test('an already cancelled request starts nothing', async () => {
  const shared = createSharedTranslations();
  const { runs, run } = controlled();
  await assert.rejects(shared.request('/a', run, { signal: AbortSignal.abort() }), /취소/);
  assert.equal(runs.length, 0);
});
