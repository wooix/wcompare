// src/main/tabSessions.js — 창별 프로젝트 탭 세션({ paths, active })을 작업 폴더별로 userData에 보관한다.
// 경로를 믿어도 되는지는 여기서 판단하지 않는다 — 저장 전에는 ipc.js가, 열 때는 project.js가 검문한다.
// 여기서는 "지금 작업 폴더 안의 .wcproj"만 디스크에 남기고, 읽을 때도 같은 조건으로 거른다.
const fs = require('node:fs');
const path = require('node:path');

const VERSION = 1;
const nfc = file => file.normalize('NFC');

// 탭 수에는 상한을 두지 않는다 — 사용자가 연 탭은 몇 개든 모두 되살린다.
function clean(session) {
  const paths = [...new Set((Array.isArray(session?.paths) ? session.paths : [])
    .filter(file => typeof file === 'string' && file && file.length <= 4096))];
  return { paths, active: paths.includes(session?.active) ? session.active : null };
}

// dir 안의 .wcproj인가. 글자 비교가 아니라 `..`을 풀어낸 경로로 판단한다(dir/../evil.wcproj는 밖이다).
// macOS는 같은 폴더를 NFC로도 NFD로도 돌려주므로 양쪽을 NFC로 맞춰 비교한다. 경로 문자열 자체는 바꾸지 않는다.
function containedIn(dir) {
  const base = nfc(path.resolve(dir));
  return (item) => {
    if (!path.isAbsolute(item) || !/\.wcproj$/i.test(item)) return false;
    const rel = path.relative(base, nfc(path.resolve(item)));
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
}

// file: 저장 파일. workspace(): 지금 작업 폴더의 절대경로(모르면 null). quitting(): 앱이 종료 중인가.
function createTabSessions({ file, workspace, quitting = () => false }) {
  const live = new Map(); // 창 id → 열려 있는 창의 세션
  let kept = []; // 닫힌 창의 세션 — 다음 일반 실행 때 되살린다
  let keptKey; // kept를 읽어 온 작업 폴더의 키(작업 폴더가 바뀌면 다시 읽는다)

  const root = () => { try { return workspace() || null; } catch { return null; } };
  const within = (dir, session) => clean({ ...session, paths: session.paths.filter(containedIn(dir)) });
  // 작업 폴더의 저장 키는 NFC다. 예전 실행이 NFD로 남긴 키도 같은 폴더로 본다.
  const keysFor = (workspaces, key) => Object.keys(workspaces).filter(name => nfc(name) === key);

  function readAll() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const workspaces = data?.version === VERSION && data.workspaces;
      return workspaces && typeof workspaces === 'object' && !Array.isArray(workspaces) ? workspaces : {};
    } catch { return {}; } // 세션 파일이 깨졌다고 앱이 죽으면 안 된다
  }

  function sync() {
    const dir = root();
    const key = dir && nfc(dir);
    if (key === keptKey) return dir;
    keptKey = key;
    const workspaces = dir ? readAll() : {};
    kept = keysFor(workspaces, key).flatMap(name => (Array.isArray(workspaces[name]) ? workspaces[name] : []))
      .map(session => within(dir, clean(session))).filter(session => session.paths.length);
    return dir;
  }

  // 저장 실패가 탭 전환·창 닫기·종료를 막지 않게 한다.
  function persist() {
    const dir = sync();
    if (!dir) return;
    try {
      const sessions = [...live.values(), ...kept].map(session => within(dir, session)).filter(session => session.paths.length);
      const workspaces = readAll();
      const key = nfc(dir);
      for (const name of keysFor(workspaces, key)) delete workspaces[name];
      if (sessions.length) workspaces[key] = sessions;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ version: VERSION, workspaces }, null, 2)}\n`);
      fs.renameSync(tmp, file); // 같은 볼륨 → 원자적
    } catch (error) { console.warn('프로젝트 탭을 저장하지 못했습니다:', error.message); }
  }

  // 지난 실행의 세션을 꺼낸다(창마다 하나). 꺼낸 세션은 assign으로 새 창에 넘겨야 다시 저장된다.
  function take() {
    sync();
    const sessions = kept;
    kept = [];
    return sessions;
  }

  // 되살린 세션을 새 창의 것으로 삼는다. 렌더러가 다시 저장하기 전까지 디스크는 그대로다.
  function assign(id, session) { live.set(id, clean(session)); }

  const get = id => live.get(id) || null;

  // 렌더러가 보낸 최신 세션. 사용자가 새로 작업을 시작했으므로 닫힌 창의 세션은 버린다(종료 중에는 지킨다).
  function save(id, session) {
    sync();
    live.set(id, clean(session));
    if (!quitting()) kept = [];
    persist();
  }

  // 창이 닫혔다. 종료 중이거나 탭이 있는 마지막 창이면 다음 실행 때 되살릴 수 있게 남긴다.
  function close(id) {
    const session = live.get(id);
    if (!session) return;
    sync();
    live.delete(id);
    const others = [...live.values()].some(other => other.paths.length);
    if (session.paths.length && (quitting() || !others)) kept.push(session);
    persist();
  }

  // 이름 변경·이동·삭제를 따라간다. mapPath는 그대로면 같은 경로를, 지워졌으면 null을 돌려준다.
  function remap(mapPath) {
    sync();
    let changed = false;
    const move = session => {
      const next = clean({ paths: session.paths.map(mapPath).filter(Boolean), active: session.active && mapPath(session.active) });
      if (next.active === session.active && next.paths.length === session.paths.length
        && next.paths.every((item, index) => item === session.paths[index])) return session;
      changed = true;
      return next;
    };
    for (const [id, session] of live) live.set(id, move(session));
    kept = kept.map(move).filter(session => session.paths.length);
    if (changed) persist();
    return changed;
  }

  return { take, assign, get, save, close, remap };
}

module.exports = { createTabSessions };
