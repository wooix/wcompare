const fs = require('node:fs');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const exec = promisify(execFile);
// Finder-launched apps need a standalone CLI. The app executable can start the GUI instead.
const candidates = [
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
];

function executable() {
  for (const bin of candidates) {
    try { fs.accessSync(bin, fs.constants.X_OK); return bin; } catch { /* check the next installation location */ }
  }
  throw new Error('프로젝트를 보내려면 Tailscale을 설치하고 연결해 주세요.');
}

async function run(args, timeout) {
  const bin = executable();
  let result;
  try { result = await exec(bin, args, { timeout, maxBuffer: 128 * 1024 }); }
  catch (error) { throw new Error(error.stderr?.trim() || error.stdout?.trim() || 'Tailscale 파일 전송에 실패했습니다.'); }
  // The GUI can report a launch error on stdout with exit status zero, even for file cp.
  if (/Tailscale GUI failed to start|Cannot run Tailscale GUI/i.test(result.stdout + result.stderr)) {
    throw new Error('Tailscale 명령줄 도구가 필요합니다. Tailscale 설정에서 CLI를 설치해 주세요.');
  }
  return result.stdout;
}

async function targets() {
  const output = await run(['file', 'cp', '--targets'], 10000);
  return output.split('\n').map(line => line.trim().split(/\s+/, 2))
    .filter(([ip, name]) => net.isIPv4(ip) && name)
    .map(([ip, name]) => ({ ip, name }));
}

async function send(file, target) {
  await run(['file', 'cp', '--update-interval=0', file, target.ip + ':'], 30 * 60 * 1000);
}

module.exports = { targets, send };
