// The service worker answers in a real Chrome: session, card set, toolbar icon title.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './harness.mjs';

let b;
let ext;
before(async () => {
  b = await launch({ picker: null });
  ext = await b.openExtPage('pages/popup.html');
});
after(async () => {
  if (b) await b.close();
});

const send = (type, payload = {}) =>
  ext.eval(`chrome.runtime.sendMessage(${JSON.stringify({ to: 'sw', type, payload })})`);

test('session/get from a plugin page: off', async () => {
  assert.deepEqual(await send('session/get'), { session: { state: 'off' }, tabId: null, transcriber: null, hasKey: false });
});

test('cardset/get gives 12 cards', async () => {
  const set = await send('cardset/get');
  assert.equal(set.cards.length, 12);
  assert.equal(set.companyId, 'own');
});

test('toolbar icon title: BC assistant: off', async () => {
  assert.equal(await b.evalSW(`chrome.action.getTitle({})`), 'BC assistant: off');
});

test('session/start from a plugin page is refused', async () => {
  const r = await send('session/start', { pageId: 'p1' });
  assert.equal(r.ok, false);
  assert.deepEqual(await send('session/get'), { session: { state: 'off' }, tabId: null, transcriber: null, hasKey: false });
});

test('the icon switches to on and back (paths resolve)', async () => {
  await b.evalSW(`BC.session.start({ tabId: 424242, pageId: 'e2e' })`);
  assert.equal(await b.evalSW(`chrome.action.getTitle({})`), 'BC assistant: on');
  await b.evalSW(`BC.session.stop('user')`);
  assert.equal(await b.evalSW(`chrome.action.getTitle({})`), 'BC assistant: off');
});

test('no errors in plugin contexts', () => {
  assert.deepEqual(b.problems, []);
});
