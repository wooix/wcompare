const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { render, publish, openUrl, folderName, guard } = require('../src/main/browserReader');

const KEY = 'a'.repeat(64);
const PNG = Buffer.from('iVBORw0KGgo=', 'base64');
const sha = (bytes, encoding = 'hex') => crypto.createHash('sha256').update(bytes).digest(encoding);

function fixture(t, extra = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-browser-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const site = path.join(dir, 'site');
  const source = path.join(dir, "R&D 'paper' 한글.pdf");
  fs.writeFileSync(source, '%PDF-1.4');
  const contents = {
    'index.html': '<html>STORED-INDEX</html>',
    'read-offline.html': '<html>STORED-OFFLINE</html>',
    'app.js': 'STORED_SCRIPT()',
    'manuscript.js': 'STORED_SCRIPT()',
    'styles.css': 'STORED-STYLE{}',
    'book.json': JSON.stringify({ id: 'paper-1', title: 'T', source: `paper://${KEY}/source.pdf`, pdf: `paper://${KEY}/source.pdf` }),
    'originals.json': '{}', 'references.json': '{}', 'terminology.json': '[]', 'reading-index.json': '{}', 'search.json': '[]',
    'reader-equations.json': '{"blocks":{}}',
    'chapters/abstract1.html': '<p>초록</p>',
    'chapters/S1.html': '<figure><img src="media/a &amp; b.png" alt=""></figure><math><mi>x</mi></math></script><script>EVIL()</script>',
    'media/a & b.png': PNG,
    ...extra,
  };
  const files = {};
  for (const [name, value] of Object.entries(contents)) {
    const file = path.join(site, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
    files[name] = sha(fs.readFileSync(file));
  }
  return { dir, site, source, result: { site, files, savedAt: '2026-01-01T00:00:00.000Z' } };
}

const scriptsOf = html => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
const offline = html => {
  const context = { window: {} };
  vm.runInNewContext(scriptsOf(html).find(text => text.startsWith('window.PAPER_OFFLINE=')), context);
  return JSON.parse(JSON.stringify(context.window.PAPER_OFFLINE));
};

for (const kind of ['web', 'interpretation']) {
  test(`${kind}: the page is the app template with stored data, and only its own scripts may run`, t => {
    const { result, site, source } = fixture(t);
    const html = render(result, kind, source);
    assert.doesNotMatch(html, /STORED[-_]/);
    assert.doesNotMatch(html, /<script [^>]*src=|<link rel="stylesheet"/);
    assert.match(html, kind === 'web' ? /id="sidebar"/ : /class="folio-bar"/);
    assert.match(html, /id="toc"/);

    const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
    assert.match(policy, /default-src 'none'/);
    const scriptPolicy = policy.split('; ').find(part => part.startsWith('script-src'));
    assert.doesNotMatch(scriptPolicy, /unsafe|https?:|file:|\*/);
    const scripts = scriptsOf(html);
    assert.deepEqual(scriptPolicy.split(' ').slice(1), scripts.map(text => `'sha256-${sha(text, 'base64')}'`));
    assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script>'));
    for (const text of scripts) assert.doesNotThrow(() => new vm.Script(text));

    const data = offline(html);
    const href = pathToFileURL(source).href.replace('&', '%26').replaceAll("'", '%27');
    assert.equal(data['book.json'].pdf, href);
    assert.equal(fileURLToPath(data['book.json'].source), source);
    assert.doesNotMatch(html, /paper:\/\/[a-f0-9]{64}/);
    assert.ok(data['chapters/S1.html'].includes(`src="data:image/png;base64,${PNG.toString('base64')}"`));
    assert.ok(data['chapters/S1.html'].includes('<math><mi>x</mi></math>'));
    assert.match(html, /url\('data:font\/woff2;base64,/);
    assert.doesNotMatch(html, /url\('fonts\//);
    assert.equal(fs.readFileSync(path.join(site, 'read-offline.html'), 'utf8'), '<html>STORED-OFFLINE</html>');
  });
}

test('changed, linked, missing or malformed stored files are refused', t => {
  const changed = fixture(t);
  fs.appendFileSync(path.join(changed.site, 'chapters/S1.html'), 'x');
  assert.throws(() => render(changed.result, 'web', changed.source), /내용이 바뀌어/);

  const linked = fixture(t);
  const outside = path.join(linked.dir, 'outside.png');
  fs.writeFileSync(outside, PNG); // same bytes, so only the location gives it away
  fs.rmSync(path.join(linked.site, 'media/a & b.png'));
  fs.symlinkSync(outside, path.join(linked.site, 'media/a & b.png'));
  assert.throws(() => render(linked.result, 'web', linked.source), /허용되지 않은 위치/);

  const missing = fixture(t);
  delete missing.result.files['originals.json'];
  assert.throws(() => render(missing.result, 'web', missing.source), /필요한 파일/);

  const malformed = fixture(t, { 'book.json': '{};EVIL()' });
  assert.throws(() => render(malformed.result, 'web', malformed.source), SyntaxError);
  assert.throws(() => render(fixture(t).result, '../web', malformed.source), /종류/);
});

test('an image that is not part of the reader is left out instead of being read', t => {
  const { result, source, dir } = fixture(t, { 'chapters/S1.html': '<img src="media/../../secret.png">' });
  fs.writeFileSync(path.join(dir, 'secret.png'), PNG);
  assert.equal(offline(render(result, 'web', source))['chapters/S1.html'], '<img src="media/../../secret.png">');
});

test('paper markup cannot navigate or embed, and links stay within the web, the page and its PDF', () => {
  class Element {
    get innerHTML() { return this.html; }
    set innerHTML(value) { this.html = value; }
    insertAdjacentHTML(position, value) { this.html = position + value; }
  }
  const listeners = {};
  const source = 'file:///papers/a%20b.pdf';
  vm.runInNewContext(`(${guard})(${JSON.stringify(source)})`, { Element, URL,
    location: { href: 'file:///app/read-offline.html#S1' }, addEventListener: (name, listener) => { listeners[name] = listener; } });
  const node = new Element();
  node.innerHTML = '<p>a</p><META http-equiv=refresh><iframe src=x></iframe><metadata>';
  assert.equal(node.html, '<p>a</p>&lt;META http-equiv=refresh>&lt;iframe src=x></iframe><metadata>');
  node.insertAdjacentHTML('beforeend', '<script >x</script>');
  assert.equal(node.html, 'beforeend&lt;script >x</script>');

  const click = href => {
    const link = { href, getAttribute: name => (name === 'href' ? link.href : null), setAttribute: (_name, value) => { link.href = value; } };
    let blocked = false;
    listeners.click({ target: { closest: () => link }, preventDefault: () => { blocked = true; }, stopImmediatePropagation() {} });
    return blocked ? null : link.href;
  };
  assert.equal(click('#S2'), '#S2');
  assert.equal(click('read-offline.html'), 'read-offline.html');
  assert.equal(click('https://example.com/'), 'https://example.com/');
  assert.equal(click(source + '#page%3D3'), source + '#page=3');
  assert.equal(click(source + '#S1'), source);
  assert.equal(click('file:///etc/passwd'), null);
  assert.equal(click('javascript:alert(1)'), null);
  assert.equal(click('paper://other/index.html'), null);
});

test('publishing replaces one page per reader, clears old ones and refuses other names and links', t => {
  const { dir } = fixture(t);
  const base = path.join(dir, 'browser-readers');
  const name = folderName('/papers/한글', KEY);
  assert.notEqual(name, folderName('/papers/other', KEY));
  const first = publish('one', base, name);
  assert.equal(publish('two', base, name), first);
  assert.equal(fs.readFileSync(fileURLToPath(first), 'utf8'), 'two');
  assert.deepEqual(fs.readdirSync(path.join(base, name)), ['read-offline.html']);

  fs.mkdirSync(path.join(base, 'mine'));
  publish('three', base, 'b'.repeat(64), Date.now() + 8 * 24 * 60 * 60 * 1000);
  assert.deepEqual(fs.readdirSync(base).sort(), ['b'.repeat(64), 'mine']);

  assert.throws(() => publish('x', base, '../escape'), /이름/);
  fs.symlinkSync(path.join(dir, 'site'), path.join(base, 'c'.repeat(64)));
  assert.throws(() => publish('x', base, 'c'.repeat(64)), /폴더가 아닙니다/);
  assert.equal(fs.readFileSync(path.join(dir, 'site/read-offline.html'), 'utf8'), '<html>STORED-OFFLINE</html>');
});

test('macOS opens the page with the default browser, not the default app for HTML files', async () => {
  const url = 'file:///x/read-offline.html';
  const calls = [];
  const options = { platform: 'darwin', run: async (...args) => { calls.push(args.slice(0, 2)); },
    openExternal: () => assert.fail('must not use the file association') };
  await openUrl(url, { ...options, browserFor: async scheme => { assert.equal(scheme, 'https://'); return { path: '/Applications/Safari.app' }; } });
  assert.deepEqual(calls, [['/usr/bin/open', ['-a', '/Applications/Safari.app', url]]]);
  await assert.rejects(openUrl(url, { ...options, browserFor: async () => { throw new Error('none'); } }), /찾지 못했습니다/);
  await assert.rejects(openUrl(url, { ...options, browserFor: async () => ({ path: '/Applications/Safari.app' }),
    run: async () => { throw new Error('exit 1'); } }), /열지 못했습니다/);
});
