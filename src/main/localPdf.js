const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const localModel = require('./localModel');

const worker = path.resolve(__dirname, '../../resources/pdf-links/translateLocal.py');
const PIPELINE_VERSION = 5;

function runWorker(connection, input, output, { signal, onProgress }) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(connection.python, ['-u', worker, input, output], {
      signal,
      env: { ...process.env, WCOMPARE_LLAMA_BASE_URL: connection.baseUrl, WCOMPARE_LLAMA_KEY: connection.key,
        WCOMPARE_LLAMA_MODEL: connection.model, WCOMPARE_LLAMA_REMOTE: String(Boolean(connection.remote)),
        PYTHONDONTWRITEBYTECODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let failure;
    let result;
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-1500); });
    createInterface({ input: child.stdout }).on('line', line => {
      try {
        const message = JSON.parse(line);
        if (message.result) result = message.result;
        else if (message.error) failure = message.error;
        else if (Number.isInteger(message.done)) onProgress?.({ done: message.done, ...(Number.isInteger(message.total) && { total: message.total }) });
      } catch { /* stdout is reserved for progress and the worker result. */ }
    });
    child.on('error', error => { failure = error.message; });
    child.once('close', code => {
      if (signal.aborted) reject(new Error('번역이 취소되었습니다.'));
      else if (code !== 0 || !result || !fs.existsSync(output)) reject(new Error(failure || stderr.trim() || `로컬 PDF 번역 실패 (${code})`));
      else resolve({ output, ...result, model: connection.modelName });
    });
  });
}

function translateLocalPdf(input, { output, onProgress, backend = 'local' }) {
  const controller = new AbortController();
  const { signal } = controller;
  onProgress?.({ done: 0, stage: 'loading-local' });
  const cancelled = new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('번역이 취소되었습니다.')), { once: true });
  });
  const promise = Promise.race([localModel.acquire(backend), cancelled]).then(connection => {
    signal.throwIfAborted();
    onProgress?.({ done: 0, stage: 'local-translation' });
    return runWorker(connection, input, output, { signal, onProgress });
  }).finally(() => localModel.release(backend));
  return { output, promise, cancel: () => controller.abort() };
}

module.exports = { translateLocalPdf, PIPELINE_VERSION };
