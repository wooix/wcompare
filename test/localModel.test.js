const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

test('local PDF jobs share the authenticated server and retain it while a job is active', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wcompare-local-server-'));
  t.mock.method(os, 'homedir', () => directory);
  const localModel = require('../src/main/localModel');
  const bin = path.join(directory, 'llama-server');
  const model = path.join(directory, 'model.gguf');
  fs.writeFileSync(model, '');
  fs.writeFileSync(bin, `#!${process.execPath}
const http = require('node:http');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/v1/models' && req.headers.authorization !== 'Bearer ' + process.env.LLAMA_API_KEY) {
    res.writeHead(401).end('{}');
    return;
  }
  res.end(JSON.stringify({ status: 'ok', data: [{ id: 'index-translate-9b' }] }));
}).listen(port, '127.0.0.1');
`, { mode: 0o755 });
  const env = { WCOMPARE_LLAMA_SERVER: bin, WCOMPARE_LOCAL_GGUF: model, WCOMPARE_LOCAL_PYTHON: process.execPath };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  t.after(() => { localModel.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  localModel.setSelected('local');
  const first = localModel.acquire();
  const second = localModel.acquire();
  try {
    assert.equal(first, second);
    const connection = await first;
    assert.equal(localModel.status().state, 'ready');
    assert.equal((await fetch(connection.origin + '/v1/models')).status, 401);
    localModel.setSelected(null);
    assert.equal((await fetch(connection.origin + '/health')).status, 200);
  } finally {
    localModel.release();
    localModel.release();
  }
  const { origin } = await first;
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    try { await fetch(origin + '/health', { signal: AbortSignal.timeout(200) }); }
    catch { assert.equal(localModel.status().state, 'idle'); return; }
    await delay(50);
  }
  assert.fail('llama-server remained running');
});
