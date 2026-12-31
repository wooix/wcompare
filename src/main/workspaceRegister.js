// src/main/workspaceRegister.js — 끌어다 놓은 PDF들을 작업 폴더의 프로젝트 폴더로 등록한다. electron 미의존.
// 원본은 읽기만 한다. 한 파일의 실패가 나머지를 막지 않는다.
const fs = require('node:fs');
const path = require('node:path');
const workspace = require('./workspace');
const workspaceProjects = require('./workspaceProjects');
const projectFolders = require('./projectFolders');

// sources: preload가 드롭된 File에서 얻은 절대경로. open(source, use)는 그 PDF의 논문을 준비해 use(paper)를 부른다.
// 결과: { rel, added: [{ name, rel }], reused: [{ name, rel }], failed: [{ name, reason }] }
async function registerPdfs(root, relDir, sources, open) {
  const base = fs.realpathSync(root);
  const rel = workspace.dirRel(base, relDir);
  workspaceProjects.locateDir(base, rel);
  const result = { rel, added: [], reused: [], failed: [] };
  const seen = new Set(); // 이번에 결과로 돌려준 프로젝트
  const before = new Set(fs.readdirSync(path.join(base, rel)));
  for (const source of Array.isArray(sources) ? sources : []) {
    const name = typeof source === 'string' && source ? path.basename(source) : '알 수 없는 파일';
    try {
      if (typeof source !== 'string' || !path.isAbsolute(source)) throw new Error('파일 위치를 확인할 수 없습니다.');
      if (!/\.pdf$/i.test(source)) throw new Error('PDF 파일이 아닙니다.');
      if (!fs.statSync(source).isFile() || !(await workspace.looksLikeDocument(source))) throw new Error('PDF 형식이 아닙니다.');
      const outer = open(source, paper => projectFolders.ensure(base, rel, paper, {
        fill: paper.document === 'translation',
        ...(paper.document !== 'translation' && { name: workspaceProjects.defaultName(name) }),
      }));
      const made = path.basename(outer);
      const list = before.has(made) || seen.has(made) ? result.reused : result.added;
      seen.add(made);
      list.push({ name, rel: rel ? `${rel}/${made}` : made });
    } catch (error) {
      result.failed.push({ name, reason: error.code ? `등록하지 못했습니다 (${error.code}).` : error.message });
    }
    await new Promise(resolve => setImmediate(resolve)); // 여러 파일을 처리하는 동안 화면이 멈추지 않게
  }
  return result;
}

module.exports = { registerPdfs };
