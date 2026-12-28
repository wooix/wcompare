const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const state = require('../src/main/readerProjectState');

const KEY = 'a'.repeat(64);
const HASH = 'b'.repeat(64);
const READING = 'paper-reader-state-v1:book';
const NOTES = 'paper-reader-highlights-v1';

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-reader-state-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function paperIn(base, manifest = true) {
  const original = path.join(base, 'stash', HASH, 'original');
  fs.mkdirSync(original, { recursive: true });
  if (manifest) fs.writeFileSync(path.join(base, 'project.wcproj'), '{}');
  const source = path.join(original, 'paper.pdf');
  fs.writeFileSync(source, '%PDF');
  return source;
}

test('only a paper inside a real project folder gets its own origin and state file', t => {
  const root = workspace(t);
  const first = state.locate(paperIn(path.join(root, 'A.wcproj')), KEY);
  const second = state.locate(paperIn(path.join(root, 'sub', 'B.wcproj')), KEY);
  assert.match(first.host, /^[a-f0-9]{64}$/);
  assert.notEqual(first.host, KEY);
  assert.notEqual(first.host, second.host);
  assert.equal(first.file, path.join(root, 'A.wcproj', 'stash', HASH, 'annotations', 'reader-state', `${KEY}.json`));
  assert.equal(state.locate(paperIn(root, false), KEY), null); // shared workspace stash
  assert.equal(state.locate(paperIn(path.join(root, 'C.wcproj'), false), KEY), null); // no project.wcproj
  assert.equal(state.locate(paperIn(path.join(root, '.D.wcproj')), KEY), null);
  assert.equal(state.locate(path.join(root, 'A.wcproj', 'stash', HASH, 'original', 'paper.pdf'), '../x'), null);
  fs.symlinkSync(path.join(root, 'A.wcproj'), path.join(root, 'L.wcproj'));
  assert.equal(state.locate(path.join(root, 'L.wcproj', 'stash', HASH, 'original', 'paper.pdf'), KEY).host, first.host);
});

test('state files are validated, replaced atomically and never written through links', t => {
  const root = workspace(t);
  const location = state.locate(paperIn(path.join(root, 'A.wcproj')), KEY);
  assert.equal(state.read(location.file, KEY), null);
  const saved = state.write(location, { [READING]: '{"font":19}' });
  assert.equal(saved.revision, 1);
  assert.deepEqual(state.read(location.file, KEY), { ...saved, state: { [READING]: '{"font":19}' } });
  assert.equal(state.write(location, {}).revision, 2);
  assert.throws(() => state.write(location, { '../escape': 'x' }));
  assert.throws(() => state.write(location, { [READING]: 5 }));
  assert.deepEqual(fs.readdirSync(path.dirname(location.file)), [`${KEY}.json`]);

  fs.writeFileSync(location.file, 'not json');
  assert.deepEqual(state.read(location.file, KEY), { invalid: true });
  state.write(location, { [NOTES]: '[]' });
  const names = fs.readdirSync(path.dirname(location.file));
  assert.equal(names.length, 2); // the unreadable file is kept beside the new one
  assert.equal(fs.readFileSync(path.join(path.dirname(location.file), names.find(name => name.includes('.invalid-'))), 'utf8'), 'not json');

  const other = state.locate(paperIn(path.join(root, 'B.wcproj')), KEY);
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(other.root, 'annotations'));
  assert.throws(() => state.write(other, { [NOTES]: '[]' }), /링크/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('a page saves only while the file is the one it was given', t => {
  const root = workspace(t);
  const location = state.locate(paperIn(path.join(root, 'A.wcproj')), KEY);
  const page = state.open(location, { [NOTES]: '["old"]', other: 'dropped' });
  assert.equal(page.state, null);
  assert.deepEqual(page.legacy, { [NOTES]: '["old"]' });
  assert.equal(state.save(location, { token: 'unknown', seq: 1, state: {} }).status, 409);
  const first = state.save(location, { token: page.token, seq: 1, state: { [NOTES]: '["a"]' } });
  assert.equal(first.status, 200);
  assert.equal(state.save(location, { token: page.token, seq: 1, state: {} }).status, 409); // replayed
  assert.equal(state.save(location, { token: page.token, seq: 2, state: { bad: 'x' } }).status, 413);

  const second = state.open(location);
  assert.deepEqual(second.state, { [NOTES]: '["a"]' });
  assert.equal(second.legacy, null);
  assert.equal(second.stamp, first.stamp);
  assert.equal(state.save(location, { token: second.token, seq: 1, state: { [NOTES]: '["b"]' } }).status, 200);
  assert.equal(state.save(location, { token: page.token, seq: 3, state: { [NOTES]: '["c"]' } }).status, 200); // same file, other window

  // Replaced from outside (the other Mac): the open pages may not overwrite it; their state is kept aside.
  const outside = { ...JSON.parse(fs.readFileSync(location.file, 'utf8')), stamp: '11111111-1111-4111-8111-111111111111', state: { [NOTES]: '["remote"]' } };
  fs.writeFileSync(location.file, JSON.stringify(outside));
  assert.equal(state.save(location, { token: second.token, seq: 2, state: { [NOTES]: '["late"]' } }).status, 409);
  assert.deepEqual(state.read(location.file, KEY).state, { [NOTES]: '["remote"]' });
  const aside = fs.readdirSync(path.dirname(location.file)).find(name => name.includes('.unsaved-'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(location.file), aside), 'utf8')).state, { [NOTES]: '["late"]' });
  assert.equal(state.save(location, { token: page.token, seq: 4, state: {} }).status, 409);
  assert.deepEqual(state.open(location).state, { [NOTES]: '["remote"]' });
});

function browser(location, config, stored = {}) {
  class Storage {
    getItem(key) { return Object.hasOwn(this, key) ? this[key] : null; }
    setItem(key, value) { this[key] = String(value); }
    removeItem(key) { delete this[key]; }
    clear() { Object.keys(this).forEach(key => delete this[key]); }
  }
  const localStorage = Object.assign(new Storage(), stored);
  const posts = [];
  const fetch = async (_url, { body }) => {
    const { status, ...rest } = state.save(location, JSON.parse(body));
    posts.push(status);
    return { status, ok: status === 200, json: async () => rest };
  };
  vm.runInNewContext(state.clientScript(config), { window: { localStorage }, document: { addEventListener() {}, visibilityState: 'visible' },
    addEventListener() {}, location: { origin: 'paper://x' }, setTimeout, clearTimeout, fetch, URL });
  return { localStorage, posts };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 700));

test('the reader script restores the folder state, adopts legacy settings once and saves changes', async t => {
  const root = workspace(t);
  const location = state.locate(paperIn(path.join(root, 'A.wcproj')), KEY);
  assert.match(state.inject('<!doctype html><html><head><meta charset="utf-8">'), /<head><script src="\/\.wcompare-reader-sync\.js"><\/script><meta/);
  assert.ok(state.inject('<p>x').startsWith('<script'));
  assert.ok(!state.clientScript({ legacy: { [NOTES]: '</script> ' } }).includes('</script>'));

  // No file yet: settings from the shared reader address are adopted and written into the folder.
  const first = browser(location, state.open(location, { [NOTES]: '["legacy"]' }));
  assert.equal(first.localStorage.getItem(NOTES), '["legacy"]');
  await settle();
  assert.deepEqual(state.read(location.file, KEY).state, { [NOTES]: '["legacy"]' });
  first.localStorage.setItem(READING, '{"font":20}');
  first.localStorage.setItem('unrelated', 'kept out');
  await settle();
  assert.deepEqual(state.read(location.file, KEY).state, { [NOTES]: '["legacy"]', [READING]: '{"font":20}' });

  // Another Mac (empty localStorage) opening the same folder gets the file, not stale local values.
  const second = browser(location, state.open(location, { [NOTES]: '["ignored"]' }), { [NOTES]: '["stale"]', unrelated: 'mine' });
  assert.equal(second.localStorage.getItem(NOTES), '["legacy"]');
  assert.equal(second.localStorage.getItem(READING), '{"font":20}');
  assert.equal(second.localStorage.getItem('unrelated'), 'mine');
  await settle();
  assert.deepEqual(second.posts, []);
});
