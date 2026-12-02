// Usage counter (PRD 2, "Данные", "Счётчик"): records are cumulative per track; the month gets the difference.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServiceWorker } from '../helpers/fake-chrome.mjs';

// Local time of this computer, as the month rule uses it. Month is 1-based here.
const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const rec = (over = {}) => ({ callId: 'c1', engine: 'assemblyai', track: 'lead', audioSeconds: 0, ...over });

// Replaces Date.now for one test; set `now` to move the clock.
function clock(t, start) {
  const c = { now: start };
  t.mock.method(Date, 'now', () => c.now);
  return c;
}

test('cumulative records add only the difference: 10, 20, 30 s make 30 s, not 60', async (t) => {
  const { BC, fake } = startServiceWorker();
  clock(t, at(2026, 12, 2));
  await BC.usage.startCall({ callId: 'c1', startedAt: at(2026, 12, 2) });
  for (const audioSeconds of [10, 20, 30]) assert.equal(await BC.usage.apply(rec({ audioSeconds })), true);
  assert.deepEqual(fake.stores.local.get('usage'), {
    lastCall: { callId: 'c1', startedAt: at(2026, 12, 2), byEngine: { assemblyai: { lead: 30 } } },
    month: { ym: '2026-12', byEngine: { assemblyai: { lead: 30 } } },
  });
});

test('the two tracks are counted apart, also when their records arrive together', async (t) => {
  const { BC } = startServiceWorker();
  clock(t, at(2026, 12, 2));
  await BC.usage.startCall({ callId: 'c1', startedAt: at(2026, 12, 2) });
  await Promise.all([
    BC.usage.apply(rec({ track: 'lead', audioSeconds: 10 })),
    BC.usage.apply(rec({ track: 'rep', audioSeconds: 4 })),
    BC.usage.apply(rec({ track: 'lead', audioSeconds: 25 })),
    BC.usage.apply(rec({ track: 'rep', audioSeconds: 9 })),
  ]);
  const { month, lastCall } = await BC.usage.read();
  assert.deepEqual(month.byEngine.assemblyai, { lead: 25, rep: 9 });
  assert.deepEqual(lastCall.byEngine.assemblyai, { lead: 25, rep: 9 });
});

test('a record of another call changes no numbers and counts as not ours', async (t) => {
  const { BC } = startServiceWorker();
  clock(t, at(2026, 12, 2));
  assert.equal(await BC.usage.apply(rec({ audioSeconds: 5 })), false); // no call started yet
  await BC.usage.startCall({ callId: 'c1', startedAt: at(2026, 12, 2) });
  await BC.usage.apply(rec({ audioSeconds: 10 }));
  assert.equal(await BC.usage.apply(rec({ callId: 'c0', audioSeconds: 500 })), false);
  const { month, lastCall } = await BC.usage.read();
  assert.equal(month.byEngine.assemblyai.lead, 10);
  assert.equal(lastCall.callId, 'c1');
});

// The points sit next to the edge of the local month: in a time zone away from UTC, UTC would put one of them in the other month.
test('a new month starts from zero; a new call replaces lastCall', async (t) => {
  const { BC } = startServiceWorker();
  const c = clock(t, at(2026, 11, 30, 23, 30));
  await BC.usage.startCall({ callId: 'nov', startedAt: c.now });
  await BC.usage.apply(rec({ callId: 'nov', audioSeconds: 100 }));
  assert.deepEqual((await BC.usage.read()).month, { ym: '2026-11', byEngine: { assemblyai: { lead: 100 } } });

  c.now = at(2026, 12, 1, 0, 30);
  await BC.usage.startCall({ callId: 'dec', startedAt: c.now });
  const r = await BC.usage.read();
  assert.deepEqual(r.month, { ym: '2026-12', byEngine: {} });
  assert.equal(r.lastCall.callId, 'dec');
  assert.equal(await BC.usage.apply(rec({ callId: 'nov', audioSeconds: 150 })), false);
  await BC.usage.apply(rec({ callId: 'dec', audioSeconds: 7 }));
  assert.equal((await BC.usage.read()).month.byEngine.assemblyai.lead, 7);
});

test('starting the same call again keeps its numbers', async (t) => {
  const { BC } = startServiceWorker();
  clock(t, at(2026, 12, 2));
  await BC.usage.startCall({ callId: 'c1', startedAt: at(2026, 12, 2) });
  await BC.usage.apply(rec({ audioSeconds: 10 }));
  await BC.usage.startCall({ callId: 'c1', startedAt: at(2026, 12, 2) });
  await BC.usage.apply(rec({ audioSeconds: 15 }));
  assert.equal((await BC.usage.read()).month.byEngine.assemblyai.lead, 15);
});

test('a smaller record never lowers the count', async (t) => {
  const { BC } = startServiceWorker();
  clock(t, at(2026, 12, 2));
  await BC.usage.startCall({ callId: 'c1', startedAt: at(2026, 12, 2) });
  await BC.usage.apply(rec({ audioSeconds: 10 }));
  assert.equal(await BC.usage.apply(rec({ audioSeconds: 4 })), true);
  assert.equal((await BC.usage.read()).month.byEngine.assemblyai.lead, 10);
});

test('a record that breaks the agreement throws and counts nothing', async (t) => {
  const { BC } = startServiceWorker();
  clock(t, at(2026, 12, 2));
  await BC.usage.startCall({ callId: 'c1', startedAt: at(2026, 12, 2) });
  assert.throws(() => BC.usage.apply(rec({ audioSeconds: -1 })), /audioSeconds must be a number >= 0/);
  assert.throws(() => BC.usage.apply(rec({ track: 'mic' })), /track must be one of lead \| rep/);
  assert.equal((await BC.usage.read()).month.byEngine.assemblyai, undefined);
});
