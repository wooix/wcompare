// test/e2e/dict-shortcut.spec.js — macOS 사전 앱 조회(diff 모드):
// Dict OFF 게이트 / ON 시 1회 조회 / 같은 선택 중복 전송 방지 / 검증된 dict:// URL / 비단어 거절.
// 실제 사전 앱은 띄우지 않는다(WCOMPARE_DICT_FAKE로 main이 URL 열기만 흉내 — 검증·URL 조립은 실제 코드).
// 호출 횟수·결과는 렌더러 훅 window.__wc.dictCalls()/dictLast()로 본다 — contextBridge 객체는 동결되어
// 페이지에서 window.wcompare.dict.lookup을 스텁으로 덮어쓸 수 없기 때문(접근 방식 명시).
const { test, expect, _electron: electron } = require('@playwright/test');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const MAIN = path.join(__dirname, '..', '..', 'src', 'main', 'main.js');

// e2e 공통: 렌더러가 localStorage에 남기는 UI 상태(보기 형태 wc-layout, Night, Dict)가
// spec 사이로 새지 않도록 userData를 이 파일 전용 임시 폴더로 격리한다. 공유 프로필을 쓰면
// 요약 패널이 열린 채로 시작해 pane 폭이 달라지고, 배율·스크롤을 재는 테스트가 실행 순서에 따라 흔들린다.
const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-ud-'));
const ENV = { ...process.env, WCOMPARE_DICT_FAKE: '1' };

// 3행·5행 모두 정확히 "apple" — 서로 다른 선택 이벤트가 같은 텍스트를 내므로
// lastSent 중복 방지 로직을 실제로 밟게 된다(단순 no-op 이벤트가 아니라).
// 7행은 한글(비단어), 9행은 URL처럼 보이는 텍스트 — main이 not-word로 거절해야 한다.
const MD_LEFT = ['# Dict test', '', 'apple', '', 'apple', '', '사과 한 개', '', 'https://example.com/a?b=c'].join('\n');

function tmpMd(body) {
  const p = path.join(os.tmpdir(), `wc-dictx-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
  fs.writeFileSync(p, body);
  return p;
}
const valueHas = (win, side, s) => win.waitForFunction(
  ([sd, str]) => window.__wc?.editorApi.getValue(sd).includes(str), [side, s], { timeout: 20000 });

async function selectLine(win, line) {
  await win.evaluate((ln) => {
    const ed = window.__wc.editorApi.innerOf('left');
    const endCol = ed.getModel().getLineMaxColumn(ln);
    ed.setSelection({ startLineNumber: ln, startColumn: 1, endLineNumber: ln, endColumn: endCol });
  }, line);
}
async function setDict(win, want) {
  const on = /ON/.test((await win.locator('#btn-dict').textContent()) || '');
  if (on !== want) await win.click('#btn-dict');
  await expect(win.locator('#btn-dict')).toHaveText(want ? 'Dict: ON' : 'Dict: OFF');
}
const dictCalls = (win) => win.evaluate(() => window.__wc.dictCalls());

async function launch() {
  const a = tmpMd(MD_LEFT);
  const b = tmpMd('plain right side\n');
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${USER_DATA}`, a, b], env: ENV });
  const win = await app.firstWindow();
  await win.waitForSelector('.monaco-diff-editor', { timeout: 20000 });
  await valueHas(win, 'left', 'apple');
  return { app, win, files: [a, b] };
}

test('Dict OFF에서는 텍스트를 선택해도 사전을 호출하지 않는다', async () => {
  const { app, win, files } = await launch();
  await setDict(win, false);

  await selectLine(win, 3);
  await win.waitForTimeout(700); // 디바운스(300ms)+IPC가 지나도록 넉넉히 기다린 뒤
  expect(await dictCalls(win)).toBe(0);

  await app.close();
  files.forEach((f) => fs.rmSync(f, { force: true }));
});

test('Dict ON에서 선택하면 사전 조회 1회, 같은 선택 반복은 추가 호출이 없다', async () => {
  const { app, win, files } = await launch();
  await setDict(win, true);

  // ② 첫 선택 → 1회 호출, 선택 텍스트가 검증된 dict:// URL로 조립된다
  await selectLine(win, 3);
  await win.waitForFunction(() => window.__wc.dictCalls() === 1, null, { timeout: 8000 });
  await win.waitForFunction(() => window.__wc.dictLast() !== null, null, { timeout: 8000 });
  expect(await win.evaluate(() => window.__wc.dictLast()))
    .toEqual({ ok: true, word: 'apple', url: 'dict://apple' });

  // ③ 같은 텍스트("apple")를 다른 행에서 다시 선택 → lastSent 중복 방지로 추가 호출 없음
  await selectLine(win, 5);
  await win.waitForTimeout(700);
  expect(await dictCalls(win)).toBe(1);

  await app.close();
  files.forEach((f) => fs.rmSync(f, { force: true }));
});

test('영어 단어가 아닌 선택(한글·URL)은 main이 not-word로 거절한다', async () => {
  const { app, win, files } = await launch();
  await setDict(win, true);

  for (const [line, calls] of [[7, 1], [9, 2]]) {
    await selectLine(win, line);
    await win.waitForFunction((n) => window.__wc.dictCalls() === n, calls, { timeout: 8000 });
    await win.waitForFunction(() => window.__wc.dictLast()?.ok === false, null, { timeout: 8000 });
    expect(await win.evaluate(() => window.__wc.dictLast())).toEqual({ ok: false, code: 'not-word' });
  }

  // 거절 뒤에도 정상 단어는 다시 조회된다
  await selectLine(win, 3);
  await win.waitForFunction(() => window.__wc.dictLast()?.ok === true, null, { timeout: 8000 });
  expect((await win.evaluate(() => window.__wc.dictLast())).url).toBe('dict://apple');

  await app.close();
  files.forEach((f) => fs.rmSync(f, { force: true }));
});
