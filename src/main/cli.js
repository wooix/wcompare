// src/main/cli.js — process.argv에서 최대 2개 파일 경로를 추출한다.
const fs = require('node:fs');
const path = require('node:path');

// 비패키징: argv = [electron, appPathOrMainJs, ...userArgs] → slice(2)
// 패키징:   argv = [exe, ...userArgs]                        → slice(1)
function parsePair(argv, isPackaged = false) {
  const start = isPackaged ? 1 : 2;
  const args = argv.slice(start).filter((a) => a !== '.' && !a.startsWith('-'));
  const files = args.filter((a) => { try { return fs.statSync(a).isFile() || isProjectFolder(a); } catch { return false; } })
    .map((a) => path.resolve(a));
  return { left: files[0] || null, right: files[1] || null };
}

// 프로젝트 폴더(<이름>.wcproj/project.wcproj)는 폴더지만 문서처럼 열 수 있는 인자다.
function isProjectFolder(file) {
  const name = path.basename(path.resolve(file));
  if (name.startsWith('.') || !/\.wcproj$/i.test(name)) return false;
  try { return fs.statSync(path.join(file, 'project.wcproj')).isFile(); } catch { return false; }
}

// 낱개 .wcproj 파일과 프로젝트 폴더 모두 — pane에 문서로 올리지 않고 프로젝트로 연다.
const isProjectPath = file => typeof file === 'string' && /\.wcproj$/i.test(file);

function isMcpBridgeLaunch(argv, appPath) {
  const firstArgument = argv.slice(1).find(argument => !argument.startsWith('-'));
  return !!firstArgument && path.resolve(firstArgument) === path.join(appPath, 'dist', 'mcp', 'server.cjs');
}

module.exports = { parsePair, isMcpBridgeLaunch, isProjectPath };
