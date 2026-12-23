import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './harness.mjs';

let b;
before(async () => { b = await launch({ picker: null }); });
after(async () => { if (b) await b.close(); });

const call = (callId, overrides = {}) => ({ callId, startedAt: 1000, meetCode: 'abc-defg-hij', ...overrides });
const segment = (track, startMs, text, overrides = {}) => ({ callId: 'unused', track, startMs, endMs: startMs + 10, text, isFinal: true, ...overrides });
const evalStore = (expression) => b.evalSW(expression);

test('call store persists, filters, orders, sweeps and recovers IndexedDB writes', async () => {
  await evalStore("chrome.storage.local.set({ saveTranscripts: true }); BC.callStore.removeAll()");

  // begin, three phrases, end, list and chronological get order
  await evalStore("BC.callStore.begin({callId:'basic',startedAt:1000,meetCode:null})");
  for (const [at, text] of [[300, 'third'], [100, 'first'], [200, 'second']]) {
    await evalStore(`BC.callStore.addPhrase('basic', ${JSON.stringify(segment('lead', at, text))})`);
  }
  await evalStore("BC.callStore.end({callId:'basic',stopReason:'call_ended',endedAt:500})");
  let rows = await evalStore("BC.callStore.list()");
  assert.equal(rows.find((x) => x.callId === 'basic').phraseCount, 3);
  let result = await evalStore("BC.callStore.get('basic')");
  assert.deepEqual(result.phrases.map((p) => p.text), ['first', 'second', 'third']);

  // drafts, whitespace and unknown call are dropped
  await evalStore("BC.callStore.begin({callId:'filter',startedAt:1000})");
  assert.equal(await evalStore(`BC.callStore.addPhrase('filter', ${JSON.stringify(segment('lead', 1, 'draft', { isFinal: false }))})`), false);
  assert.equal(await evalStore(`BC.callStore.addPhrase('filter', ${JSON.stringify(segment('lead', 2, '   '))})`), false);
  assert.equal(await evalStore(`BC.callStore.addPhrase('missing', ${JSON.stringify(segment('lead', 3, 'orphan'))})`), false);
  await evalStore(`BC.callStore.end({callId:'filter',stopReason:'call_ended',endedAt:${Date.now()}})`);
  assert.equal((await evalStore("BC.callStore.get('filter')")).call.phraseCount, 0);

  // sequence follows arrival; get sorts by time across tracks
  await evalStore("BC.callStore.begin({callId:'tracks',startedAt:1000})");
  for (const [track, at, text] of [['rep', 300, 'late'], ['lead', 100, 'early'], ['rep', 200, 'middle']]) {
    await evalStore(`BC.callStore.addPhrase('tracks', ${JSON.stringify(segment(track, at, text))})`);
  }
  await evalStore("BC.callStore.end({callId:'tracks',stopReason:'call_ended',endedAt:900})");
  result = await evalStore("BC.callStore.get('tracks')");
  assert.deepEqual(result.phrases.map((p) => p.seq), [2, 3, 1]);
  assert.deepEqual(result.phrases.map((p) => p.text), ['early', 'middle', 'late']);

  // late final after end adds text but leaves the close timestamp intact
  await evalStore(`BC.callStore.addPhrase('tracks', ${JSON.stringify(segment('lead', 400, 'late arrival'))})`);
  result = await evalStore("BC.callStore.get('tracks')");
  assert.equal(result.call.endedAt, 900);
  assert.equal(result.call.phraseCount, 4);

  // toggle prevents new calls and phrases while retaining prior text
  await evalStore("chrome.storage.local.set({saveTranscripts:false}); BC.callStore.begin({callId:'disabled',startedAt:1})");
  assert.equal(await evalStore("BC.callStore.get('disabled')"), null);
  await evalStore("chrome.storage.local.set({saveTranscripts:true}); BC.callStore.begin({callId:'toggle',startedAt:1})");
  await evalStore(`BC.callStore.addPhrase('toggle', ${JSON.stringify(segment('lead', 10, 'kept'))})`);
  await evalStore("chrome.storage.local.set({saveTranscripts:false})");
  await evalStore(`BC.callStore.addPhrase('toggle', ${JSON.stringify(segment('lead', 20, 'dropped'))})`);
  assert.equal((await evalStore("BC.callStore.get('toggle')")).call.phraseCount, 1);
  await evalStore("chrome.storage.local.set({saveTranscripts:true})");

  // interrupted close, empty call removal, empty grace period
  await evalStore("BC.callStore.begin({callId:'interrupted',startedAt:1})");
  await evalStore(`BC.callStore.addPhrase('interrupted', ${JSON.stringify(segment('lead', 77, 'last'))})`);
  await evalStore("BC.callStore.begin({callId:'empty-open',startedAt:1})");
  await evalStore("BC.callStore.begin({callId:'empty-closed',startedAt:1}); BC.callStore.end({callId:'empty-closed',stopReason:'call_ended',endedAt:1000})");
  await evalStore("BC.callStore.begin({callId:'empty-expired',startedAt:1}); BC.callStore.end({callId:'empty-expired',stopReason:'call_ended',endedAt:1000})");
  rows = await evalStore("BC.callStore.list({now:62001})");
  result = await evalStore("BC.callStore.get('interrupted')");
  assert.equal(result.call.status, 'closed'); assert.equal(result.call.stopReason, 'interrupted'); assert.equal(result.call.endedAt, 77);
  assert.equal(await evalStore("BC.callStore.get('empty-open')"), null);
  assert.equal(await evalStore("BC.callStore.get('empty-expired')"), null);
  assert.ok(rows.every((x) => x.callId !== 'empty-closed'));

  // current session survives sweep and cannot be removed; removeAll deletes only closed calls and phrases
  await evalStore("BC.callStore.begin({callId:'active',startedAt:1})");
  await evalStore(`BC.callStore.addPhrase('active', ${JSON.stringify(segment('rep', 1, 'active phrase'))})`);
  const protection = await evalStore("(() => { const old=BC.session.get; BC.session.get=async()=>({callId:'active'}); return BC.callStore.list().then(async()=>({call:await BC.callStore.get('active'),remove:await BC.callStore.remove('active'),deleted:await BC.callStore.removeAll()})).finally(()=>BC.session.get=old); })()");
  assert.equal(protection.call.call.status, 'open'); assert.equal(protection.remove, 'in_progress');
  assert.ok((await evalStore("BC.callStore.get('active')")).call);
  assert.equal(await evalStore("BC.callStore.remove('basic')"), true);
  assert.equal(await evalStore("BC.callStore.get('basic')"), null);

  // many serialized writes have exact byte/count/sequence totals
  await evalStore("BC.callStore.begin({callId:'bulk',startedAt:1})");
  for (let i = 1; i <= 200; i++) await evalStore(`BC.callStore.addPhrase('bulk', ${JSON.stringify(segment(i % 2 ? 'lead' : 'rep', i, `phrase ${i}`))})`);
  result = await evalStore("BC.callStore.get('bulk')");
  assert.equal(result.call.phraseCount, 200);
  assert.equal(result.call.bytes, result.phrases.reduce((sum, p) => sum + new TextEncoder().encode(p.text).length, 0));
  assert.deepEqual(result.phrases.map((p) => p.seq).sort((x, y) => x - y), Array.from({ length: 200 }, (_, i) => i + 1));

  // reopening after worker sleep must preserve data and continue sequence
  await evalStore("BC.callStore.end({callId:'bulk',stopReason:'call_ended',endedAt:999})");
  await evalStore("BC.callStore._testClose?.()");
  await evalStore(`BC.callStore.addPhrase('bulk', ${JSON.stringify(segment('lead', 300, 'after reopen'))})`);
  result = await evalStore("BC.callStore.get('bulk')");
  assert.equal(result.call.phraseCount, 201);
  assert.equal(result.phrases.filter((p) => p.seq === 201).length, 1);
});

test('session changes create and close saved calls with the Meet code and stop reason', async () => {
  await evalStore("chrome.storage.local.set({saveTranscripts:true}); BC.callStore.removeAll()");
  const meet = await b.openMeet();
  await b.turnOn(meet);
  const callId = await evalStore("BC.session.get().then((s) => s.callId)");
  let saved;
  for (let i = 0; i < 30; i++) {
    saved = await evalStore(`BC.callStore.get(${JSON.stringify(callId)})`);
    if (saved?.call) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(saved?.call, 'session start creates a saved call');
  assert.equal(saved.call.status, 'open');
  assert.equal(saved.call.meetCode, 'abc-defg-hij');
  await evalStore("BC.session.stop('user')");
  saved = await evalStore(`BC.callStore.get(${JSON.stringify(callId)})`);
  assert.equal(saved.call.status, 'closed');
  assert.equal(saved.call.stopReason, 'user');

  // A late final still belongs to the call id captured before the next call starts.
  await evalStore(`BC.callStore.addPhrase(${JSON.stringify(callId)}, ${JSON.stringify(segment('lead', 10, 'late final'))})`);
  assert.equal((await evalStore(`BC.callStore.get(${JSON.stringify(callId)})`)).phrases[0].text, 'late final');
  await b.turnOn(meet);
  const nextCallId = await evalStore("BC.session.get().then((s) => s.callId)");
  assert.notEqual(nextCallId, callId);
  const next = await evalStore(`BC.callStore.get(${JSON.stringify(nextCallId)})`);
  assert.equal(next.call.status, 'open');
  assert.equal(next.call.phraseCount, 0);
  await evalStore(`BC.callStore.addPhrase(${JSON.stringify(nextCallId)}, ${JSON.stringify(segment('rep', 20, 'before sleep'))})`);
  await b.stopServiceWorker();
  const afterWake = await evalStore(`BC.callStore.get(${JSON.stringify(nextCallId)})`);
  assert.equal(afterWake.call.status, 'open');
  assert.equal(afterWake.phrases[0].text, 'before sleep');
  await evalStore("BC.session.stop('call_ended')");
  assert.equal((await evalStore(`BC.callStore.get(${JSON.stringify(nextCallId)})`)).call.stopReason, 'call_ended');

  await evalStore("chrome.storage.local.set({saveTranscripts:false})");
  await b.turnOn(meet);
  const disabledCallId = await evalStore("BC.session.get().then((s) => s.callId)");
  assert.equal(await evalStore(`BC.callStore.get(${JSON.stringify(disabledCallId)})`), null);
  await evalStore("BC.session.stop('user'); chrome.storage.local.set({saveTranscripts:true})");
});
