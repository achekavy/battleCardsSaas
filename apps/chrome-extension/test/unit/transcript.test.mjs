// Transcript hub of the service worker (PRD 2): accepted messages go to subscribers (PRD 3) and,
// in test mode only, to the live-feed page. Design: docs/design/02-transcription.md, "Фоновая часть".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServiceWorker, extPageSender, settle } from '../helpers/fake-chrome.mjs';

const segment = (over = {}) => ({
  track: 'lead',
  text: 'Optimove dorogo',
  isFinal: false,
  startMs: 1000,
  endMs: 1800,
  receivedAt: 2000,
  engine: 'assemblyai',
  ...over,
});
const status = { state: 'live', engine: 'assemblyai', since: 1 };
const liveSender = extPageSender('live');
const testModeOn = () => ({ local: new Map([['testMode', true]]), session: new Map() });

test('subscribers get every accepted message, each with its own copy', () => {
  const { BC } = startServiceWorker();
  const a = [];
  const b = [];
  BC.transcript.subscribe((type, payload) => a.push([type, payload]));
  BC.transcript.subscribe((type, payload) => b.push([type, payload]));
  assert.deepEqual(BC.transcript.accept('TranscriptSegment', segment()), []);
  assert.deepEqual(BC.transcript.accept('UtteranceEnd', { track: 'lead', at: 3000 }), []);
  assert.deepEqual(a, [
    ['TranscriptSegment', segment()],
    ['UtteranceEnd', { track: 'lead', at: 3000 }],
  ]);
  assert.deepEqual(b, a);
  a[0][1].text = 'changed by the first subscriber';
  assert.equal(b[0][1].text, 'Optimove dorogo');
});

test('an invalid message is refused with its errors and reaches nobody', () => {
  const { BC } = startServiceWorker();
  const heard = [];
  BC.transcript.subscribe((type) => heard.push(type));
  const errors = BC.transcript.accept('TranscriptSegment', segment({ track: 'mic' }));
  assert.match(errors[0], /track must be one of lead \| rep/);
  assert.deepEqual(BC.transcript.accept('UtteranceEnd', { track: 'lead' }), ['at must be a number']);
  assert.deepEqual(heard, []);
});

test('an empty text is a valid segment: the engine can close a phrase without words', () => {
  const { BC } = startServiceWorker();
  assert.deepEqual(BC.transcript.accept('TranscriptSegment', segment({ text: '' })), []);
});

test('only transcript types are accepted here', () => {
  const { BC } = startServiceWorker();
  assert.deepEqual(BC.transcript.accept('UsageRecord', {}), ['not a transcript message: "UsageRecord"']);
});

test('unsubscribe stops the delivery', () => {
  const { BC } = startServiceWorker();
  const heard = [];
  const off = BC.transcript.subscribe((type) => heard.push(type));
  BC.transcript.accept('TranscriptSegment', segment());
  off();
  BC.transcript.accept('TranscriptSegment', segment());
  assert.deepEqual(heard, ['TranscriptSegment']);
});

test('a subscriber that throws does not stop the others', (t) => {
  const { BC } = startServiceWorker();
  t.mock.method(console, 'error', () => {});
  const heard = [];
  BC.transcript.subscribe(() => {
    throw new Error('broken subscriber');
  });
  BC.transcript.subscribe((type) => heard.push(type));
  assert.deepEqual(BC.transcript.accept('TranscriptSegment', segment()), []);
  assert.deepEqual(heard, ['TranscriptSegment']);
});

test('the live page gets its port only in test mode; other pages and other port names are disconnected', async () => {
  const { BC, fake } = startServiceWorker({ storage: testModeOn() });
  const fromPopup = fake.connect('live-feed', extPageSender('popup'));
  const otherName = fake.connect('feed', liveSender);
  await settle();
  assert.equal(fromPopup.disconnected, true);
  assert.equal(otherName.disconnected, true);

  const port = fake.connect('live-feed', liveSender);
  await settle();
  assert.equal(port.disconnected, false);
  BC.transcript.accept('TranscriptSegment', segment());
  BC.transcript.accept('TranscriberStatus', status);
  await settle();
  assert.deepEqual(port.posted, [
    { type: 'TranscriptSegment', payload: segment() },
    { type: 'TranscriberStatus', payload: status },
  ]);
});

test('without test mode the live port is closed at once', async () => {
  const { fake } = startServiceWorker();
  const port = fake.connect('live-feed', liveSender);
  await settle();
  assert.equal(port.disconnected, true);
});

test('turning test mode off closes an open live feed before the next message', async () => {
  const { BC, fake } = startServiceWorker({ storage: testModeOn() });
  const port = fake.connect('live-feed', liveSender);
  await settle();
  BC.transcript.accept('TranscriptSegment', segment());
  await settle(); // the first message is read with test mode on
  fake.stores.local.set('testMode', false);
  BC.transcript.accept('TranscriptSegment', segment({ text: 'after the switch' }));
  await settle();
  assert.deepEqual(port.posted, [{ type: 'TranscriptSegment', payload: segment() }]);
  assert.equal(port.disconnected, true);
});

// The fake port throws after closePage, so the attempt itself is counted: the code must not try at all.
test('a live page that has closed is not sent to, not even attempted', async () => {
  const { BC, fake } = startServiceWorker({ storage: testModeOn() });
  const port = fake.connect('live-feed', liveSender);
  await settle();
  let attempts = 0;
  const post = port.postMessage;
  port.postMessage = (message) => {
    attempts += 1;
    return post(message);
  };
  fake.closePage(port);
  BC.transcript.accept('TranscriptSegment', segment());
  await settle();
  assert.equal(attempts, 0);
});

test('a refused message does not reach the live page either', async () => {
  const { BC, fake } = startServiceWorker({ storage: testModeOn() });
  const port = fake.connect('live-feed', liveSender);
  await settle();
  assert.match(BC.transcript.accept('TranscriptSegment', segment({ track: 'mic' }))[0], /track/);
  await settle();
  assert.deepEqual(port.posted, []);
});
