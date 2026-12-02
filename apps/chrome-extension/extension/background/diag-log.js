// Diagnostic log of test mode: chrome.storage.local `diagLog`, the last BC.config.LOG_LIMIT entries.
// Entries are kept only while `testMode` is on. Writes go in batches, once per FLUSH_MS.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const FLUSH_MS = 250;
  const CONTEXTS = ['page', 'popup', 'options', 'sw', 'offscreen'];

  let pending = [];
  let timer = null;
  let queue = Promise.resolve();

  function serial(fn) {
    const run = queue.then(fn);
    queue = run.catch((e) => console.error('BC diagLog:', e));
    return run;
  }

  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

  // entries: [{t, type, data}]; ctx: who wrote them. Bad entries are dropped.
  function append(entries, ctx) {
    if (!Array.isArray(entries) || !CONTEXTS.includes(ctx)) return;
    for (const e of entries) {
      if (isObj(e) && typeof e.type === 'string' && Number.isFinite(e.t)) pending.push({ ...e, ctx });
    }
    // serial() already reports a failed write; this catch only keeps it from being an unhandled rejection
    if (pending.length && !timer) timer = setTimeout(() => flush().catch(() => {}), FLUSH_MS);
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    const batch = pending;
    pending = [];
    return serial(async () => {
      if (!batch.length) return;
      const { testMode, diagLog } = await chrome.storage.local.get(['testMode', 'diagLog']);
      if (testMode !== true) return;
      const all = (Array.isArray(diagLog) ? diagLog : []).concat(batch);
      await chrome.storage.local.set({ diagLog: all.slice(-BC.config.LOG_LIMIT) });
    });
  }

  async function read() {
    await flush();
    return (await chrome.storage.local.get('diagLog')).diagLog || [];
  }

  function clear() {
    clearTimeout(timer);
    timer = null;
    pending = [];
    return serial(() => chrome.storage.local.set({ diagLog: [] }));
  }

  BC.diagLog = { append, read, clear, flush };
})();
