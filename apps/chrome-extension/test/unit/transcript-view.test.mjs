import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServiceWorker, extPageSender, meetSender, settle } from '../helpers/fake-chrome.mjs';

const PUBLISHER = 'call-transcript-publisher';
const VIEW = 'call-transcript-view';
const publisher = meetSender(7);
const frame = extPageSender('call-transcript');
const synthetic = { type: 'transcript/reset', layout: 'compact', speaking: false, rows: [{ id: 1, track: 'lead', at: 0, text: 'Synthetic phrase' }] };

async function setup() {
  const { fake, BC } = startServiceWorker();
  const { callId } = await BC.session.start({ tabId: 7, pageId: 'page' });
  const register = { type: 'transcript/register', viewId: 'one', pageId: 'page', callId };
  const bind = { type: 'transcript/bind', viewId: 'one' };
  return { fake, BC, register, bind };
}

async function send(port, message) {
  port.onMessage.fire(message);
  await settle();
}

test('publisher checks actual Chrome sender metadata', async () => {
  const { fake } = await setup();
  for (const sender of [
    { ...publisher, id: 'foreign' },
    { ...publisher, origin: 'https://example.org' },
    { ...publisher, frameId: 2 },
    { ...publisher, tab: undefined },
  ]) {
    assert.equal(fake.connect(PUBLISHER, sender).disconnected, true);
  }
});

test('publisher rejects another tab, call or page as a different session', async () => {
  const { fake, register } = await setup();
  for (const [sender, message] of [
    [meetSender(8), register],
    [publisher, { ...register, callId: 'other' }],
    [publisher, { ...register, pageId: 'other' }],
  ]) {
    const port = fake.connect(PUBLISHER, sender);
    await send(port, message);
    assert.equal(port.disconnected, true);
    assert.deepEqual(port.posted, []);
  }
});

test('viewer checks the extension ID and exact iframe URL', async () => {
  const { fake } = await setup();
  for (const sender of [
    extPageSender('popup'),
    { ...frame, id: 'foreign' },
    { ...frame, origin: 'null' },
    { ...frame, url: frame.url + '#copy' },
  ]) {
    assert.equal(fake.connect(VIEW, sender).disconnected, true);
  }
});

test('only the paired view receives updates and its ID is single-use', async () => {
  const { fake, register, bind } = await setup();
  const pub = fake.connect(PUBLISHER, publisher);
  await send(pub, register);
  assert.deepEqual(pub.posted, [{ type: 'transcript/registered', viewId: 'one' }]);

  const wrong = fake.connect(VIEW, frame);
  await send(wrong, { ...bind, viewId: 'other' });
  assert.equal(wrong.disconnected, true);
  const view = fake.connect(VIEW, frame);
  await send(pub, synthetic);
  assert.deepEqual(view.posted, []);
  await send(view, bind);
  assert.deepEqual(pub.posted.at(-1), { type: 'transcript/ready', viewId: 'one' });

  const second = fake.connect(VIEW, frame);
  await send(second, bind);
  assert.equal(second.disconnected, true);
  await send(view, synthetic);
  await send(pub, synthetic);
  assert.deepEqual(view.posted, [synthetic]);
  assert.equal(pub.posted.length, 2);
  assert.deepEqual(second.posted, []);

  fake.closePage(view);
  assert.equal(pub.disconnected, true);
  const replay = fake.connect(PUBLISHER, publisher);
  await send(replay, register);
  assert.equal(replay.disconnected, true);
});

test('disconnect during registration or view binding discards late handshake messages', async () => {
  const { fake, register, bind } = await setup();
  const closed = fake.connect(PUBLISHER, publisher);
  closed.onMessage.fire(register);
  fake.closePage(closed);
  await settle();
  assert.deepEqual(closed.posted, []);

  const pub = fake.connect(PUBLISHER, publisher);
  await send(pub, register);
  const view = fake.connect(VIEW, frame);
  view.onMessage.fire(bind);
  fake.closePage(pub);
  await settle();
  assert.equal(view.disconnected, true);
  assert.equal(pub.posted.length, 1);
  await send(pub, synthetic);
  assert.deepEqual(view.posted, []);
});

test('malformed drawing messages are rejected without breaking the paired view', async () => {
  const { fake, register, bind } = await setup();
  const pub = fake.connect(PUBLISHER, publisher);
  const view = fake.connect(VIEW, frame);
  await send(pub, register);
  await send(view, bind);
  for (const message of [
    { ...synthetic, rows: null },
    { ...synthetic, layout: 'other' },
    { ...synthetic, speaking: null },
    { type: 'transcript/speech', speaking: 'yes' },
    { type: 'transcript/upsert', row: { ...synthetic.rows[0], at: 9e15 } },
    { type: 'transcript/upsert', row: { ...synthetic.rows[0], text: false } },
    { type: 'transcript/remove', id: '1' },
  ]) await send(pub, message);
  assert.deepEqual(view.posted, []);
  await send(pub, synthetic);
  const speaking = { type: 'transcript/speech', speaking: true };
  await send(pub, speaking);
  assert.deepEqual(view.posted, [synthetic, speaking]);
});

test('ending a session closes both ports, including with a draw pending', async () => {
  const { fake, BC, register, bind } = await setup();
  const pub = fake.connect(PUBLISHER, publisher);
  const view = fake.connect(VIEW, frame);
  await send(pub, register);
  await send(view, bind);
  const stopping = BC.session.stop('user');
  await send(pub, synthetic);
  await stopping;
  assert.equal(pub.disconnected, true);
  assert.equal(view.disconnected, true);
  assert.deepEqual(view.posted, []);
});

test('a new call cannot reuse the previous call’s view ID in the same worker', async () => {
  const { fake, BC, register } = await setup();
  const first = fake.connect(PUBLISHER, publisher);
  await send(first, register);
  await BC.session.stop('user');
  const { callId } = await BC.session.start({ tabId: 7, pageId: 'page' });
  for (const message of [register, { ...register, callId }]) {
    const port = fake.connect(PUBLISHER, publisher);
    await send(port, message);
    assert.equal(port.disconnected, true);
    assert.deepEqual(port.posted, []);
  }
  const fresh = fake.connect(PUBLISHER, publisher);
  await send(fresh, { ...register, callId, viewId: 'two' });
  assert.deepEqual(fresh.posted, [{ type: 'transcript/registered', viewId: 'two' }]);
});
