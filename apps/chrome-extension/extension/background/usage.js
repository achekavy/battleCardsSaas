// Usage counter (PRD 2): seconds of audio sent to the engine, for the last call and for the month.
// Design: docs/design/02-transcription.md, "Данные" (Счётчик). chrome.storage.local `usage`.
// UsageRecord is cumulative per track, so the month gets only the difference from the last value.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const KEY = 'usage';

  // Writes read-modify-write the same key: two tracks must not overwrite each other's additions.
  let queue = Promise.resolve();
  function serial(fn) {
    const run = queue.then(fn);
    queue = run.catch((e) => console.error('BC usage:', e));
    return run;
  }

  // Local calendar month of this computer, e.g. "2026-12".
  function monthOf(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  // Stored state as of `atMs`. A month that is over starts from zero.
  async function load(atMs) {
    const stored = (await chrome.storage.local.get(KEY))[KEY] || {};
    const ym = monthOf(atMs);
    const month = stored.month?.ym === ym ? stored.month : { ym, byEngine: {} };
    return { lastCall: stored.lastCall ?? null, month };
  }

  const save = (state) => chrome.storage.local.set({ [KEY]: state });

  // A new call replaces lastCall. The same callId again changes nothing.
  function startCall({ callId, startedAt }) {
    return serial(async () => {
      const state = await load(startedAt);
      if (state.lastCall?.callId !== callId) state.lastCall = { callId, startedAt, byEngine: {} };
      await save(state);
    });
  }

  // Counts one cumulative record. Resolves to false when it belongs to another call: nothing is counted.
  // Throws on a record that breaks the agreement.
  function apply(record) {
    const errors = BC.contracts.check.UsageRecord(record);
    if (errors.length) throw new Error(errors.join('; '));
    return serial(async () => {
      const state = await load(Date.now());
      if (state.lastCall?.callId !== record.callId) return false;
      const { engine, track, audioSeconds } = record;
      const before = state.lastCall.byEngine[engine]?.[track] ?? 0;
      if (audioSeconds <= before) return true; // nothing new, or a smaller number: keep the larger one
      state.lastCall.byEngine[engine] = { ...state.lastCall.byEngine[engine], [track]: audioSeconds };
      const monthEngine = state.month.byEngine[engine] ?? {};
      state.month.byEngine[engine] = { ...monthEngine, [track]: (monthEngine[track] ?? 0) + (audioSeconds - before) };
      await save(state);
      return true;
    });
  }

  // { lastCall, month } as stored, for the current month. Seconds.
  function read() {
    return serial(() => load(Date.now()));
  }

  BC.usage = { startCall, apply, read };
})();
