// 번역본 하나를 만드는 작업을 여러 요청이 함께 쓴다. electron 미의존(단위 테스트 가능).
// 대조와 논문 해석, 서로 다른 창의 요청이 같은 출력 경로를 원하면 작업은 하나만 돈다.
//  - 늦게 온 요청은 진행 중인 작업에 합류하고, 마지막으로 보고된 진행부터 받는다.
//  - 한 요청의 취소는 그 요청만 끝낸다. 기다리는 요청이 모두 취소하면 작업도 취소한다.
const CANCELLED = '번역이 취소되었습니다.';

function createSharedTranslations() {
  const running = new Map(); // 출력 경로 → { controller, waiters, promise, progress }

  // run({ signal, onProgress })은 번역을 끝까지 저장한 뒤 결과를 돌려준다.
  async function request(output, run, { signal, onProgress = () => {} } = {}) {
    if (signal?.aborted) throw new Error(CANCELLED);
    let entry = running.get(output);
    // 모두가 취소해 정리 중인 작업에는 합류하지 않는다. 끝난 뒤에 새로 시작한다.
    while (entry?.controller.signal.aborted) {
      await entry.promise.catch(() => {});
      if (signal?.aborted) throw new Error(CANCELLED);
      entry = running.get(output);
    }
    if (!entry) {
      const created = { controller: new AbortController(), waiters: new Set(), progress: null, promise: null };
      running.set(output, created);
      const report = detail => {
        if (created.controller.signal.aborted) return;
        created.progress = { ...created.progress, ...detail };
        for (const waiter of created.waiters) waiter.onProgress(detail);
      };
      created.promise = Promise.resolve()
        .then(() => run({ signal: created.controller.signal, onProgress: report }))
        .finally(() => { if (running.get(output) === created) running.delete(output); });
      created.promise.catch(() => {}); // 기다리던 요청이 모두 떠난 뒤의 실패
      entry = created;
    } else if (entry.progress) onProgress(entry.progress);

    const waiter = { onProgress };
    entry.waiters.add(waiter);
    let leave;
    const left = new Promise((_resolve, reject) => {
      leave = () => {
        entry.waiters.delete(waiter);
        if (!entry.waiters.size) entry.controller.abort();
        reject(new Error(CANCELLED));
      };
      signal?.addEventListener('abort', leave, { once: true });
    });
    try { return await Promise.race([entry.promise, left]); }
    finally {
      signal?.removeEventListener('abort', leave);
      entry.waiters.delete(waiter);
    }
  }

  return {
    request,
    active: output => running.has(output),
    get size() { return running.size; },
    cancelAll() { for (const entry of running.values()) entry.controller.abort(); },
  };
}

module.exports = { createSharedTranslations };
