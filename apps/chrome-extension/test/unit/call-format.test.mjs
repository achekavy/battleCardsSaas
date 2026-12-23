import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/load-scripts.mjs';

process.env.TZ = 'UTC';
const BC = loadScripts(['extension/shared/contracts.js', 'extension/shared/call-format.js']);
const f = BC.callFormat;
const ms = (s) => Date.parse(s);

test('Meet URLs only accept call paths', () => {
  assert.equal(f.meetCodeOf('https://meet.google.com/abc-defg-hij?authuser=0'), 'abc-defg-hij');
  assert.equal(f.meetCodeOf('https://meet.google.com/abc-defg-hij/'), 'abc-defg-hij');
  for (const url of ['https://meet.google.com/', 'https://meet.google.com/lookup/abc', 'https://example.com/abc-defg-hij', 'bad']) assert.equal(f.meetCodeOf(url), null);
});
test('phrase filtering and stable ordering', () => {
  const s = { track: 'lead', text: ' Hi ', isFinal: true, startMs: 2, endMs: 4 };
  assert.deepEqual(f.phraseOf(s), { track: 'lead', at: 2, endMs: 4, text: 'Hi' });
  assert.equal(f.phraseOf({ ...s, isFinal: false }), null);
  assert.equal(f.phraseOf({ ...s, text: '  ' }), null);
  const input = [{ at: 2, seq: 2 }, { at: 1, seq: 3 }, { at: 2, seq: 1 }];
  assert.deepEqual(f.sortPhrases(input), [input[1], input[2], input[0]]);
  assert.equal(input[0].seq, 2);
});
test('local time, durations, size, day labels, and file output', () => {
  assert.equal(f.formatTime(ms('2026-12-23T14:30:00Z')), '14:30');
  assert.equal(f.formatClock(ms('2026-12-23T14:31:51Z')), '14:31:51');
  assert.deepEqual([0, 29000, 30000, 42 * 60000, 65 * 60000].map(f.formatDuration), ['<1 min', '<1 min', '1 min', '42 min', '1 h 05 min']);
  assert.deepEqual([0, 40960, 209715].map(f.formatSize), ['0 MB', '<0.1 MB', '0.2 MB']);
  const now = ms('2026-12-23T00:10:00Z');
  assert.equal(f.dayLabel(now, now), 'Today');
  assert.equal(f.dayLabel(ms('2026-12-22T23:59:00Z'), now), 'Yesterday');
  assert.equal(f.dayLabel(ms('2026-12-16T12:00:00Z'), now), '16 Dec 2026');
  const call = { callId: 'c/1', startedAt: ms('2026-12-23T14:30:00Z'), endedAt: ms('2026-12-23T15:12:00Z'), status: 'closed', meetCode: 'abc-defg-hij' };
  assert.equal(f.fileName(call), '2026-12-23_14-30_c_1.md');
  assert.equal(f.fileText(call, [{ callId: 'c/1', seq: 1, track: 'lead', at: ms('2026-12-23T14:31:51Z'), text: 'Hello' }]), '# Call, 23 Dec 2026, 14:30–15:12 (42 min), Meet abc-defg-hij\n\n[14:31:51] Lead: Hello\n');
  // No Meet code: no comma and no "Meet …". A call across midnight names both dates.
  assert.equal(f.fileText({ ...call, meetCode: null }, []).split('\n')[0], '# Call, 23 Dec 2026, 14:30–15:12 (42 min)');
  const night = { ...call, startedAt: ms('2026-12-23T23:50:00Z'), endedAt: ms('2026-12-24T00:20:00Z') };
  assert.equal(f.fileText(night, []).split('\n')[0], '# Call, 23 Dec 2026, 23:50 – 24 Dec 2026, 00:20 (30 min), Meet abc-defg-hij');
  assert.equal(f.callTitle(night), 'Call, 23 Dec 2026, 23:50 – 24 Dec 2026, 00:20 (30 min), Meet abc-defg-hij');
  assert.equal(f.callTitle({ ...call, status: 'open', endedAt: null }), 'Call, 23 Dec 2026, from 14:30, Meet abc-defg-hij');
});
test('day grouping preserves input order and sweep closes or drops correctly', () => {
  const now = ms('2026-12-23T12:00:00Z');
  const calls = [{ startedAt: now }, { startedAt: ms('2026-12-22T12:00:00Z') }, { startedAt: ms('2026-12-23T11:00:00Z') }];
  assert.deepEqual(f.groupByDay(calls, now).map((g) => [g.label, g.calls.length]), [['Today', 1], ['Yesterday', 1], ['Today', 1]]);
  const items = [
    { callId: 'a', status: 'open', phraseCount: 1, lastPhraseAt: 10 },
    { callId: 'b', status: 'open', phraseCount: 0 },
    { callId: 'c', status: 'open', phraseCount: 1, lastPhraseAt: 11 },
    { callId: 'd', status: 'closed', phraseCount: 0, endedAt: now - 60001 },
  ];
  assert.deepEqual(f.planSweep(items, 'c', now), { close: [{ callId: 'a', endedAt: 10 }], drop: ['b', 'd'] });
});

// Final review of saved calls: the checks the design asks for and task 3 left out.
test('local time in a second time zone: not UTC', () => {
  const at = ms('2026-12-23T23:50:00Z');
  const call = { callId: 'c1', startedAt: at, endedAt: ms('2026-12-24T00:20:00Z'), status: 'closed', meetCode: null };
  const saved = process.env.TZ;
  process.env.TZ = 'Asia/Kolkata'; // UTC+05:30: the next calendar day, and minutes that UTC hours would not give
  try {
    assert.equal(f.formatTime(at), '05:20');
    assert.equal(f.formatClock(at + 51000), '05:20:51');
    assert.equal(f.fileName(call), '2026-12-24_05-20_c1.md');
    assert.equal(f.callTitle(call), 'Call, 24 Dec 2026, 05:20–05:50 (30 min)'); // one local day, though UTC crosses midnight
    assert.equal(f.dayLabel(at, ms('2026-12-24T12:00:00Z')), 'Today');
  } finally {
    process.env.TZ = saved;
  }
  assert.equal(f.formatTime(at), '23:50');
});

test('meetCodeOf agrees with MEETING_PATH on the same addresses; phraseOf takes only lead and rep', () => {
  for (const url of ['https://meet.google.com/abc-defg-hij', 'https://meet.google.com/abc-defg-hij?authuser=1', 'https://meet.google.com/abc-defg-hij/', 'https://meet.google.com/', 'https://meet.google.com/lookup/abc', 'https://meet.google.com/landing']) {
    assert.equal(f.meetCodeOf(url) !== null, BC.config.MEETING_PATH.test(new URL(url).pathname), url);
  }
  const s = { track: 'lead', text: 'Hi', isFinal: true, startMs: 2, endMs: 4 };
  assert.equal(f.phraseOf({ ...s, track: 'other' }), null);
  assert.equal(f.phraseOf({ ...s, text: undefined }), null);
  assert.equal(f.phraseOf(null), null);
});

test('planSweep: session off closes every open call; fresh empty and closed with phrases stay', () => {
  const now = 1_000_000;
  const items = [
    { callId: 'a', status: 'open', phraseCount: 2, lastPhraseAt: 500 },
    { callId: 'b', status: 'open', phraseCount: 0, lastPhraseAt: null },
    { callId: 'e', status: 'closed', phraseCount: 0, endedAt: now - 60000 }, // exactly the grace: stays
    { callId: 'f', status: 'closed', phraseCount: 3, endedAt: 1 },
  ];
  assert.deepEqual(f.planSweep(items, null, now), { close: [{ callId: 'a', endedAt: 500 }], drop: ['b'] });
});
