// The plugin loads in a real Chrome and the harness helpers work.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './harness.mjs';

let b;
before(async () => {
  b = await launch({ picker: null });
});
after(async () => {
  if (b) await b.close();
});

test('service worker runs and has the contracts', async () => {
  assert.equal(b.extId, 'jidlojnmggghgddajgagpodkncpionfn');
  assert.equal(await b.evalSW(`typeof BC.contracts.check.ShowCard`), 'function');
});

test('fake Meet: plugin world has BC.contracts, page world has no BC', async () => {
  const meet = await b.openMeet();
  assert.equal(await meet.evalIso(`typeof BC.contracts.hintsVisible`), 'function');
  assert.equal(await meet.evalMain(`typeof BC`), 'undefined');
  assert.equal(typeof (await meet.tabId()), 'number');
  assert.deepEqual(await meet.pip(), { open: false, ours: false, mode: null, text: null });
  assert.deepEqual(await meet.panel(), { visible: false, kind: null, text: '', buttons: [] });
  await assert.rejects(() => meet.clickPanelButton('Show hints'), /panel button not found/);
  await meet.reload();
  assert.equal(await meet.evalIso(`typeof BC.contracts.hintsVisible`), 'function');
});

test('fake Meet: call is up, real mouse click works', async () => {
  const meet = await b.openMeet();
  const connected = `(window.__pcs || []).some((pc) => pc.connectionState === 'connected')`;
  for (let i = 0; i < 50; i++) {
    if (await meet.evalMain(connected)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(await meet.evalMain(connected), true, 'loopback peer connection did not connect');
  await meet.evalMain(`document.getElementById('leave').addEventListener('click', () => (window.__clicked = true))`);
  await meet.clickSelector('#leave');
  assert.equal(await meet.evalMain(`window.__clicked === true`), true);
  await meet.evalMain(`(() => {
    const d = document.createElement('div');
    d.id = 'cover';
    d.style.cssText = 'position:fixed;inset:0;z-index:9';
    document.body.append(d);
  })()`);
  await assert.rejects(() => meet.clickSelector('#presentScreen'), /covered by div#cover: #presentScreen/);
});

test('demo page opens', async () => {
  const demo = await b.openDemo();
  assert.equal(await demo.eval(`document.title`), 'BC Demo Tab');
});

test('plugin page opens in a new window; test mode and log storage work', async () => {
  const ext = await b.openExtPage('pages/popup.html', { newWindow: true });
  assert.equal(await ext.eval(`location.protocol`), 'chrome-extension:');
  await ext.close();
  assert.deepEqual(await b.diagLog(), []);
  await b.setTestMode(true);
  assert.equal(await b.evalSW(`chrome.storage.local.get('testMode').then((r) => r.testMode)`), true);
  await b.setTestMode(false);
});

test('no errors in plugin contexts', () => {
  assert.deepEqual(b.problems, []);
});
