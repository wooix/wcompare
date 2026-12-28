// test/chatAgent.test.js — 프로젝트 채팅 실행기(main/chatAgent.js). 실제 CLI 대신 가짜 실행 파일을 끼운다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const localModel = require('../src/main/localModel');
const { runAgent, agentInfo, buildAgentArgs, cleanAnswer } = require('../src/main/chatAgent');

const SECRET = 'sk-secret-token-12345';
const FAKE = `#!${process.execPath}
const fs = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  fs.writeFileSync(process.env.WC_TEST_LOG, JSON.stringify({
    args: process.argv.slice(2), prompt: input, cwd: process.cwd(),
    nodeOptions: process.env.NODE_OPTIONS ?? null, path: process.env.PATH,
  }));
  const mode = process.env.WC_TEST_MODE;
  if (mode === 'fail') { process.stderr.write('auth failed ${SECRET}\\n'); process.exit(3); }
  else if (mode === 'hang') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
  else if (mode === 'flood') process.stdout.write('x'.repeat(5000));
  else if (mode === 'empty') process.stdout.write('  \\n');
  else process.stdout.write('\\x1b[32m답변입니다\\x1b[0m\\r\\n');
});
`;

// 가짜 CLI는 프로젝트 밖에 둔다 — 프로젝트 안의 실행 파일은 runAgent가 거부한다.
function fixture(t, engine, mode = '') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-chat-agent-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'paper.wcproj');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'project.wcproj'), '{}');
  const bin = path.join(root, engine);
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  const log = path.join(root, 'request.json');
  const env = {
    ...process.env, [`WCOMPARE_${engine.toUpperCase()}`]: bin, WC_TEST_LOG: log, WC_TEST_MODE: mode,
    NODE_OPTIONS: '--require ./evil.js', PATH: `relative-bin${path.delimiter}${project}${path.delimiter}${process.env.PATH}`,
  };
  return { root, project, bin, log, env, request: () => JSON.parse(fs.readFileSync(log, 'utf8')) };
}

test('codex: 읽기 전용 실행, 정확한 모델·effort, stdin 프롬프트, 정리된 환경과 답', async (t) => {
  const f = fixture(t, 'codex');
  const progress = [];
  const answer = await runAgent({
    cwd: f.project, prompt: '이 논문의 핵심은?', env: f.env, onProgress: d => progress.push(d),
    translate: { engine: 'codex', codexModel: 'gpt-test', codexEffort: 'high' },
  });
  assert.equal(answer, '답변입니다', 'ANSI와 공백을 걷어낸 답만 돌려준다');
  const { args, prompt, cwd, nodeOptions, path: childPath } = f.request();
  assert.equal(args[0], 'exec');
  assert.equal(args.at(-1), '-');
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(args.includes('--ephemeral') && args.includes('--skip-git-repo-check'));
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-test');
  assert.ok(args.includes('model_reasoning_effort="high"'));
  assert.ok(args.includes('project_doc_max_bytes=0'));
  assert.deepEqual(args.slice(-3), ['--ignore-user-config', '--ignore-rules', '-'], '사용자 config·rules 없이, 마지막 dash 앞에 둔다');
  assert.ok(!args.some(a => /bypass|dangerously|full-auto/.test(a)));
  assert.equal(prompt, '이 논문의 핵심은?');
  assert.ok(!args.includes(prompt), '프롬프트는 argv가 아니라 stdin으로 간다');
  assert.equal(cwd, f.project);
  assert.equal(nodeOptions, null);
  const dirs = childPath.split(path.delimiter);
  assert.ok(dirs.every(d => path.isAbsolute(d)), '상대 PATH 항목은 뺀다');
  assert.ok(!dirs.includes(f.project), '프로젝트 폴더는 PATH에서 뺀다');
  assert.ok(progress.length > 0 && progress.every(d => typeof d === 'string'));
});

test('claude: 읽기 도구만, MCP·프로젝트 설정·세션 저장 없이 stdin으로 실행', async (t) => {
  const f = fixture(t, 'claude');
  const answer = await runAgent({ cwd: f.project, prompt: '질문', env: f.env, translate: { engine: 'claude', claudeModel: 'opus' } });
  assert.equal(answer, '답변입니다');
  const { args, prompt } = f.request();
  assert.equal(args[0], '-p');
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'Read,Glob,Grep');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--no-session-persistence'));
  assert.ok(args.includes('--disable-slash-commands'));
  assert.ok(!args.includes('--mcp-config'));
  assert.equal(args[args.indexOf('--model') + 1], 'opus');
  assert.ok(!args.some(a => /dangerously|bypassPermissions|Bash|Write|Edit/.test(a)));
  assert.equal(prompt, '질문');
  assert.ok(!args.includes('질문'));
});

test('agy: plan 모드·샌드박스로 실행하고 모델이 비면 --model을 생략한다', async (t) => {
  const f = fixture(t, 'agy');
  await runAgent({ cwd: f.project, prompt: '질\x00문', env: f.env, translate: { engine: 'agy', agyModel: '' } });
  const { args } = f.request();
  assert.deepEqual(args, ['-p', '질 문', '--mode', 'plan', '--sandbox', '--disable-slash-commands']);
  assert.deepEqual(buildAgentArgs('agy', { agyModel: 'gemini-3.6-flash-low' }, 'P').slice(-2), ['--model', 'gemini-3.6-flash-low']);
});

test('모델 이름이 올바르지 않으면 기본 모델로 바꾸지 않고 거부한다', async (t) => {
  assert.throws(() => buildAgentArgs('claude', { claudeModel: '--dangerously-skip-permissions' }), /모델 이름/);
  assert.throws(() => buildAgentArgs('agy', { agyModel: 'a b' }, 'P'), /모델 이름/);
  assert.throws(() => buildAgentArgs('codex', { codexEffort: 'bogus' }));
  assert.throws(() => buildAgentArgs('other', {}), /지원하지 않는/);
  const f = fixture(t, 'claude');
  await assert.rejects(runAgent({ cwd: f.project, prompt: 'q', env: f.env, translate: { engine: 'claude', claudeModel: '-x' } }), /모델 이름/);
  assert.ok(!fs.existsSync(f.log), 'CLI를 띄우지 않는다');
});

test('실패한 CLI의 stderr는 오류 메시지에 싣지 않는다', async (t) => {
  const f = fixture(t, 'codex', 'fail');
  await assert.rejects(runAgent({ cwd: f.project, prompt: 'q', env: f.env, translate: { engine: 'codex' } }), (error) => {
    assert.match(error.message, /exit 3/);
    assert.ok(!error.message.includes(SECRET) && !error.message.includes('auth failed'));
    return true;
  });
  const empty = fixture(t, 'codex', 'empty');
  await assert.rejects(runAgent({ cwd: empty.project, prompt: 'q', env: empty.env, translate: { engine: 'codex' } }), /비어/);
});

test('취소·시간 초과·출력 폭주는 SIGTERM을 무시하는 CLI에서도 즉시 거부한다', async (t) => {
  const f = fixture(t, 'codex', 'hang');
  const base = { cwd: f.project, prompt: 'q', env: f.env, translate: { engine: 'codex' }, killGraceMs: 50 };

  const controller = new AbortController();
  const job = assert.rejects(runAgent({ ...base, signal: controller.signal }), { name: 'AbortError', message: /취소/ });
  setTimeout(() => controller.abort(), 300);
  await job;

  await assert.rejects(runAgent({ ...base, signal: AbortSignal.abort() }), /취소/);
  await assert.rejects(runAgent({ ...base, timeoutMs: 300 }), /시간이 초과/);

  const flood = fixture(t, 'codex', 'flood');
  await assert.rejects(runAgent({ cwd: flood.project, prompt: 'q', env: flood.env, translate: { engine: 'codex' }, maxOutputBytes: 100 }), /너무 길어/);
});

test('프로젝트 폴더·엔진·실행 파일 위치를 검증한다', async (t) => {
  const f = fixture(t, 'codex');
  const run = extra => runAgent({ cwd: f.project, prompt: 'q', env: f.env, translate: { engine: 'codex' }, ...extra });
  await assert.rejects(run({ cwd: 'relative/dir' }), /프로젝트 폴더/);
  await assert.rejects(run({ cwd: path.join(f.root, 'missing') }), /프로젝트 폴더/);
  await assert.rejects(run({ cwd: f.log }), /프로젝트 폴더/);
  await assert.rejects(run({ cwd: path.parse(f.root).root }), /프로젝트 폴더/);
  await assert.rejects(run({ prompt: '   ' }), /질문/);
  await assert.rejects(run({ translate: { engine: 'unknown' } }), /지원하지 않는/);
  await assert.rejects(run({ translate: undefined }), /지원하지 않는/);
  assert.ok(!fs.existsSync(f.log));

  // 프로젝트 안에 심어 둔 실행 파일은 override로 지정돼도 쓰지 않는다.
  const planted = path.join(f.project, 'codex');
  fs.copyFileSync(f.bin, planted);
  fs.chmodSync(planted, 0o755);
  await assert.rejects(run({ env: { ...f.env, WCOMPARE_CODEX: planted } }), /신뢰할 수 없/);
  assert.ok(!fs.existsSync(f.log));
});

test('로컬 엔진: 연결된 서버의 정확한 모델로 요청하고 연결을 반납한다', async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: '<think>생각</think>\n로컬 답변 ' } }] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const acquire = t.mock.method(localModel, 'acquire', async () => ({ baseUrl, key: 'local-key', model: 'exact-local-model' }));
  const release = t.mock.method(localModel, 'release', () => {});

  const answer = await runAgent({ prompt: '질문', translate: { engine: 'a100' } });
  assert.equal(answer, '로컬 답변');
  assert.deepEqual(acquire.mock.calls[0].arguments, ['a100']);
  assert.deepEqual(release.mock.calls.map(c => c.arguments), [['a100']]);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].auth, 'Bearer local-key');
  assert.equal(requests[0].body.model, 'exact-local-model');
  assert.deepEqual(requests[0].body.messages, [{ role: 'user', content: '질문' }]);
});

test('로컬 엔진이 실패해도 클라우드 CLI로 넘어가지 않는다', async (t) => {
  const f = fixture(t, 'codex');
  t.mock.method(localModel, 'acquire', async () => { throw new Error('PDF 번역 서버 연결 실패: ECONNREFUSED'); });
  const release = t.mock.method(localModel, 'release', () => {});
  const translate = { engine: 'local', cloudEngine: 'codex', codexModel: 'gpt-test' };
  await assert.rejects(runAgent({ cwd: f.project, prompt: 'q', env: f.env, translate }), /연결 실패/);
  assert.equal(release.mock.callCount(), 1);
  assert.ok(!fs.existsSync(f.log), 'codex를 실행하지 않는다');

  // 준비 중에 취소해도 연결을 반납한다.
  t.mock.method(localModel, 'acquire', () => new Promise(() => {}));
  const controller = new AbortController();
  const job = assert.rejects(runAgent({ prompt: 'q', translate, signal: controller.signal }), /취소/);
  controller.abort();
  await job;
  assert.equal(release.mock.callCount(), 2);
});

test('로컬 엔진: HTTP 오류는 본문 없이 상태만 알린다', async (t) => {
  const server = http.createServer((req, res) => { req.resume(); res.writeHead(500).end(`boom ${SECRET}`); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  t.mock.method(localModel, 'acquire', async () => ({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, key: '', model: 'm' }));
  t.mock.method(localModel, 'release', () => {});
  await assert.rejects(runAgent({ prompt: 'q', translate: { engine: 'local' } }), (error) => {
    assert.match(error.message, /HTTP 500/);
    assert.ok(!error.message.includes(SECRET));
    return true;
  });
});

test('agentInfo: 선택된 엔진과 모델(effort 포함)을 알려준다', (t) => {
  assert.deepEqual(agentInfo({ engine: 'codex', codexModel: 'gpt-test', codexEffort: 'high' }), { engine: 'codex', model: 'gpt-test · high' });
  assert.deepEqual(agentInfo({ engine: 'claude', claudeModel: 'opus', codexModel: 'gpt-test' }), { engine: 'claude', model: 'opus' });
  assert.deepEqual(agentInfo({ engine: 'agy', agyModel: '' }), { engine: 'agy', model: '' });
  assert.deepEqual(agentInfo(undefined), { engine: '', model: '' });
  t.mock.method(localModel, 'configuredModel', backend => `${backend}-model`);
  assert.deepEqual(agentInfo({ engine: 'a100', cloudEngine: 'codex', codexModel: 'gpt-test' }), { engine: 'a100', model: 'a100-model' });
  t.mock.method(localModel, 'configuredModel', () => { throw new Error('설정 없음'); });
  assert.deepEqual(agentInfo({ engine: 'onpod' }), { engine: 'onpod', model: '' });
});

test('cleanAnswer: ANSI·제어문자를 걷고 줄바꿈은 살린다', () => {
  assert.equal(cleanAnswer('\x1b[1m굵게\x1b[0m\r\n둘째 줄\x07\n'), '굵게\n둘째 줄');
  assert.equal(cleanAnswer(null), '');
});
