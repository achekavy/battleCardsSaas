import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/load-scripts.mjs';

const { liveTranscript } = loadScripts(['extension/content/live-transcript.js']);
const segment = (track, text, startMs, isFinal = false) => ({
  track, text, startMs, isFinal, endMs: startMs + 100, receivedAt: startMs + 120, engine: 'assemblyai',
});

test('interleaved tracks update their own utterances and preserve order and first time', () => {
  const transcript = liveTranscript.create();
  const lead = { id: 1, track: 'lead', at: 20, text: 'First' };
  const rep = { id: 2, track: 'rep', at: 10, text: 'Second' };
  assert.deepEqual(transcript.accept(segment('lead', lead.text, 20)), { type: 'upsert', utterance: lead });
  assert.deepEqual(transcript.accept(segment('rep', rep.text, 10)), { type: 'upsert', utterance: rep });
  const edited = { ...lead, text: 'First draft' };
  assert.deepEqual(transcript.accept(segment('lead', edited.text, 30)), { type: 'upsert', utterance: edited });
  const final = { ...lead, text: 'First final' };
  assert.deepEqual(transcript.accept(segment('lead', final.text, 40, true)), { type: 'upsert', utterance: final });
  const next = { id: 3, track: 'lead', at: 80, text: 'New final' };
  assert.deepEqual(transcript.accept(segment('lead', next.text, 80, true)), { type: 'upsert', utterance: next });
  assert.deepEqual(transcript.snapshot(), [final, rep, next]);
});

test('blank segments remove only their own draft and IDs are not reused during a call', () => {
  const transcript = liveTranscript.create();
  assert.equal(transcript.accept(segment('lead', '', 0)), null);
  transcript.accept(segment('lead', 'Draft', 1));
  transcript.accept(segment('rep', 'Another draft', 2));
  assert.deepEqual(transcript.accept(segment('lead', ' \t ', 3, true)), { type: 'remove', id: 1 });
  assert.equal(transcript.accept(segment('lead', '', 4, true)), null);
  assert.equal(transcript.accept(segment('lead', 'New', 5, true)).utterance.id, 3);
  assert.equal(transcript.accept(segment('lead', '', 6)), null);
  assert.deepEqual(transcript.snapshot().map(({ id }) => id), [2, 3]);
});

test('snapshots and deltas are independent of history; reset drops drafts and restarts IDs', () => {
  const transcript = liveTranscript.create();
  const draft = transcript.accept(segment('rep', 'Draft', 1)).utterance;
  const snapshot = transcript.snapshot();
  draft.text = 'Changed delta';
  snapshot[0].text = 'Changed snapshot';
  assert.equal(transcript.snapshot()[0].text, 'Draft');

  transcript.reset();
  assert.deepEqual(transcript.snapshot(), []);
  assert.equal(transcript.accept(segment('rep', '', 2, true)), null);
  assert.deepEqual(transcript.accept(segment('rep', 'New call', 3, true)), {
    type: 'upsert', utterance: { id: 1, track: 'rep', at: 3, text: 'New call' },
  });
});
