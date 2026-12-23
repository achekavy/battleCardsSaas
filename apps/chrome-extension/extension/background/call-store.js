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

  // Test-mode log, never with phrase text ("Журнал тестового режима" in docs/design/saved-transcripts.md).
  function log(type, data) {
    BC.diagLog?.append([{ t: Date.now(), type, data }], 'sw');
  }

  function report(where, error) {
    log('calls/error', { where, name: error?.name || 'Error' });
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

  // The call of the session, read BEFORE the operation joins the queue. Every session change up to this
  // snapshot has already queued its begin/end (onChange runs inside the change), so they run first:
  // a call that is just being turned off is closed with its own reason, not taken for interrupted.
  async function currentCallId() {
    const session = await BC.session.get();
    return session.state === 'on' ? session.callId : null;
  }

  async function sweep(db, current, now) {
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
      log('calls/interrupted', { callId: call.callId, phraseCount: call.phraseCount });
    }
    for (const callId of plan.drop) {
      callsStore.delete(callId); phrasesStore.delete(IDBKeyRange.bound([callId, 0], [callId, Infinity]));
      log('calls/dropped-empty', { callId });
    }
    await done(tx);
  }

  // A database error is logged and gives `fallback`. For list, get, remove and removeAll it is false, so the router
  // tells it from "no calls", "not found" or "0 deleted" and answers storage_error ("Сообщения" in
  // docs/design/saved-transcripts.md). begin, addPhrase and end also give false in normal cases (saving off, no call).
  async function operation(where, fallback, fn) {
    try { return await serial(async () => fn(await database())); }
    catch (error) { report(where, error); return fallback; }
  }

  const api = {
    // Follows the session, like audio-control.js. begin and end are queued right in the listener, so the queue
    // keeps the order of the changes: a phrase cannot overtake its call's start, a start cannot overtake the end.
    init() {
      if (initialized) return;
      initialized = true;
      BC.session.onChange((_public, current, prev) => {
        const ended = prev.state === 'on' && (current.state !== 'on' || prev.callId !== current.callId);
        const began = current.state === 'on' && (prev.state !== 'on' || prev.callId !== current.callId);
        if (ended) api.end({ callId: prev.callId, stopReason: current.state === 'on' ? 'user' : current.stopReason });
        if (began) {
          const tabId = current.tabId;
          const meetCode = Promise.resolve()
            .then(() => chrome.tabs.get(tabId))
            .then((tab) => BC.callFormat.meetCodeOf(tab?.url), () => null);
          api.begin({ callId: current.callId, startedAt: current.startedAt, meetCode });
        }
      });
    },
    // meetCode may be a promise (the tab's address): it is awaited inside the queue.
    begin({ callId, startedAt, meetCode = null }) {
      return operation('begin', false, async (db) => {
        const code = (await meetCode) ?? null;
        if (!(await enabled())) return false;
        const tx = db.transaction('calls', 'readwrite'); const store = tx.objectStore('calls');
        const existing = await new Promise((resolve, reject) => { const r = store.get(callId); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        if (!existing) store.add({ callId, meetCode: code, startedAt, status: 'open', endedAt: null, stopReason: null, phraseCount: 0, lastPhraseAt: null, bytes: 0 });
        await done(tx);
        if (!existing) log('calls/begin', { callId, meetCode: code });
        return !existing;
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
        // SavedPhrase has no endMs: it only moves the call's lastPhraseAt (the end of the latest phrase).
        tx.objectStore('phrases').add({ callId, seq, track: phrase.track, at: phrase.at, text: phrase.text });
        call.phraseCount = seq; call.lastPhraseAt = Math.max(call.lastPhraseAt ?? phrase.endMs, phrase.endMs); call.bytes += new TextEncoder().encode(phrase.text).length;
        calls.put(call); await done(tx); return true;
      });
    },
    end({ callId, stopReason, endedAt = Date.now() }) {
      return operation('end', false, async (db) => {
        const tx = db.transaction('calls', 'readwrite'); const store = tx.objectStore('calls');
        const call = await new Promise((resolve, reject) => { const r = store.get(callId); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        const closing = call?.status === 'open';
        if (closing) { Object.assign(call, { status: 'closed', stopReason, endedAt }); store.put(call); }
        await done(tx);
        if (closing) log('calls/end', { callId, stopReason, phraseCount: call.phraseCount });
        return Boolean(call);
      });
    },
    async list({ now = Date.now() } = {}) {
      let current;
      try { current = await currentCallId(); } catch (error) { report('list', error); return false; }
      return operation('list', false, async (db) => {
        await sweep(db, current, now);
        const tx = db.transaction('calls', 'readonly');
        const calls = await new Promise((resolve, reject) => { const r = tx.objectStore('calls').getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        await done(tx); return calls.filter((c) => c.phraseCount > 0).sort((a, b) => b.startedAt - a.startedAt);
      });
    },
    async get(callId) {
      let current;
      try { current = await currentCallId(); } catch (error) { report('get', error); return false; }
      return operation('get', false, async (db) => {
        await sweep(db, current, Date.now());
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
        // An open call is in progress (interrupted ones are closed by list, before the page shows Delete).
        if (call?.status === 'open') { await done(tx); return 'in_progress'; }
        store.delete(callId); tx.objectStore('phrases').delete(IDBKeyRange.bound([callId, 0], [callId, Infinity])); await done(tx); return true;
      });
    },
    removeAll() {
      return operation('removeAll', false, async (db) => {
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
