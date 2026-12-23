// Local IndexedDB storage for saved calls.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});
  let dbPromise = null;
  let queue = Promise.resolve();
  let initialized = false;

  const serial = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  function report(where, error) {
    BC.diagLog?.append([{ t: Date.now(), type: 'calls/error', data: { where, name: error?.name || 'Error' } }], 'sw');
  }

  function database() {
    if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(BC.config.CALLS_DB, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('calls')) db.createObjectStore('calls', { keyPath: 'callId' });
        if (!db.objectStoreNames.contains('phrases')) db.createObjectStore('phrases', { keyPath: ['callId', 'seq'] });
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onclose = () => { dbPromise = null; };
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Database upgrade blocked'));
    }).catch((error) => { dbPromise = null; throw error; });
    return dbPromise;
  }

  function done(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error || new Error('Transaction failed'));
    });
  }

  async function enabled() {
    try { const value = (await chrome.storage.local.get('saveTranscripts')).saveTranscripts; return value !== false; }
    catch { return false; }
  }

  async function sweep(db, now = Date.now()) {
    const session = await BC.session?.get?.();
    const current = session?.callId ?? null;
    const tx = db.transaction(['calls', 'phrases'], 'readwrite');
    const callsStore = tx.objectStore('calls');
    const phrasesStore = tx.objectStore('phrases');
    const calls = await new Promise((resolve, reject) => {
      const req = callsStore.getAll(); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
    const plan = BC.callFormat.planSweep(calls, current, now);
    for (const callId of plan.close) {
      const call = await new Promise((resolve, reject) => { const r = callsStore.get(callId.callId); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      if (!call || call.status !== 'open') continue;
      call.status = 'closed'; call.stopReason = 'interrupted'; call.endedAt = callId.endedAt;
      callsStore.put(call);
      BC.diagLog?.append([{ t: now, type: 'calls/interrupted', data: { callId: call.callId, phraseCount: call.phraseCount } }], 'sw');
    }
    for (const callId of plan.drop) { callsStore.delete(callId); phrasesStore.delete(IDBKeyRange.bound([callId, 0], [callId, Infinity])); }
    await done(tx);
  }

  async function operation(where, fallback, fn) {
    try { return await serial(async () => fn(await database())); }
    catch (error) { report(where, error); return fallback; }
  }

  const api = {
    init() {
      if (initialized) return;
      initialized = true;
      BC.session.onChange((_public, current, prev) => {
        const ended = prev.state === 'on' && (current.state !== 'on' || prev.callId !== current.callId);
        const began = current.state === 'on' && (prev.state !== 'on' || prev.callId !== current.callId);
        if (ended) api.end({ callId: prev.callId, stopReason: current.stopReason || 'call_ended' });
        if (began) {
          const callId = current.callId;
          const startedAt = current.startedAt;
          chrome.tabs.get(current.tabId).then((tab) => {
            return api.begin({ callId, startedAt, meetCode: BC.callFormat.meetCodeOf(tab?.url) || null });
          }).catch(() => api.begin({ callId, startedAt, meetCode: null }));
        }
      });
    },
    begin({ callId, startedAt, meetCode = null }) {
      return operation('begin', false, async (db) => {
        if (!(await enabled())) return false;
        const tx = db.transaction('calls', 'readwrite'); const store = tx.objectStore('calls');
        const existing = await new Promise((resolve, reject) => { const r = store.get(callId); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        if (!existing) store.add({ callId, meetCode, startedAt, status: 'open', endedAt: null, stopReason: null, phraseCount: 0, lastPhraseAt: null, bytes: 0 });
        await done(tx); return !existing;
      });
    },
    addPhrase(callId, segment) {
      return operation('addPhrase', false, async (db) => {
        if (!(await enabled())) return false;
        const phrase = BC.callFormat.phraseOf(segment); if (!phrase) return false;
        const tx = db.transaction(['calls', 'phrases'], 'readwrite'); const calls = tx.objectStore('calls');
        const call = await new Promise((resolve, reject) => { const r = calls.get(callId); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        if (!call) { await done(tx); return false; }
        const seq = call.phraseCount + 1;
        tx.objectStore('phrases').add({ callId, seq, ...phrase });
        call.phraseCount = seq; call.lastPhraseAt = phrase.at; call.bytes += new TextEncoder().encode(phrase.text).length;
        calls.put(call); await done(tx); return true;
      });
    },
    end({ callId, stopReason, endedAt = Date.now() }) {
      return operation('end', false, async (db) => {
        const tx = db.transaction('calls', 'readwrite'); const store = tx.objectStore('calls');
        const call = await new Promise((resolve, reject) => { const r = store.get(callId); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        if (call?.status === 'open') { Object.assign(call, { status: 'closed', stopReason, endedAt }); store.put(call); }
        await done(tx); return Boolean(call);
      });
    },
    list({ now = Date.now() } = {}) {
      return operation('list', [], async (db) => {
        await sweep(db, now);
        const tx = db.transaction('calls', 'readonly');
        const calls = await new Promise((resolve, reject) => { const r = tx.objectStore('calls').getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        await done(tx); return calls.filter((c) => c.phraseCount > 0).sort((a, b) => b.startedAt - a.startedAt);
      });
    },
    get(callId) {
      return operation('get', null, async (db) => {
        await sweep(db);
        const tx = db.transaction(['calls', 'phrases'], 'readonly'); const calls = tx.objectStore('calls');
        const call = await new Promise((resolve, reject) => { const r = calls.get(callId); r.onsuccess = () => resolve(r.result || null); r.onerror = () => reject(r.error); });
        const phrases = call ? await new Promise((resolve, reject) => { const r = tx.objectStore('phrases').getAll(IDBKeyRange.bound([callId, 0], [callId, Infinity])); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); }) : [];
        await done(tx); return call ? { call, phrases: BC.callFormat.sortPhrases(phrases) } : null;
      });
    },
    remove(callId) {
      return operation('remove', false, async (db) => {
        const tx = db.transaction(['calls', 'phrases'], 'readwrite'); const store = tx.objectStore('calls');
        const call = await new Promise((resolve, reject) => { const r = store.get(callId); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        const session = await BC.session?.get?.();
        if (call?.status === 'open' && callId === (session?.callId ?? null)) { await done(tx); return 'in_progress'; }
        store.delete(callId); tx.objectStore('phrases').delete(IDBKeyRange.bound([callId, 0], [callId, Infinity])); await done(tx); return true;
      });
    },
    removeAll() {
      return operation('removeAll', 0, async (db) => {
        const tx = db.transaction(['calls', 'phrases'], 'readwrite'); const store = tx.objectStore('calls');
        const all = await new Promise((resolve, reject) => { const r = store.getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        let deleted = 0; for (const call of all) if (call.status !== 'open') { store.delete(call.callId); tx.objectStore('phrases').delete(IDBKeyRange.bound([call.callId, 0], [call.callId, Infinity])); deleted++; }
        await done(tx); return deleted;
      });
    },
    _closeForTest() { if (dbPromise) return dbPromise.then((db) => { db.close(); dbPromise = null; }); },
  };
  BC.callStore = api;
})();
