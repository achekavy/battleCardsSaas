import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/load-scripts.mjs';

const BC = loadScripts(['extension/shared/contracts.js', 'extension/content/card-list.js']);
const mk = () => BC.cardList.create();
const ids = (n) => Array.from({ length: n }, (_, i) => `c${i + 1}`);

test('two in a row: both expanded, the second below', () => {
  const l = mk();
  assert.deepEqual(l.show('a', 1), { events: [] });
  l.show('b', 2);
  const v = l.view();
  assert.deepEqual(v.expanded, ['a', 'b']);
  assert.deepEqual(v.rows, []);
  assert.equal(v.newestId, 'b');
});

test('third: the first collapses, the second and third stay in order, no events', () => {
  const l = mk();
  l.show('a', 1);
  l.show('b', 2);
  assert.deepEqual(l.show('c', 3), { events: [] });
  const v = l.view();
  assert.deepEqual(v.expanded, ['b', 'c']);
  assert.deepEqual(v.rows, ['a']);
  assert.equal(v.newestId, 'c');
});

test('repeat of an expanded card keeps the order and makes it the newest', () => {
  const l = mk();
  l.show('a', 1);
  l.show('b', 2);
  l.show('a', 3);
  const v = l.view();
  assert.deepEqual(v.expanded, ['a', 'b']);
  assert.equal(v.newestId, 'a');
});

test('third after a repeat collapses the card mentioned longest ago, not the repeated one', () => {
  const l = mk();
  l.show('a', 1);
  l.show('b', 2);
  l.show('a', 3); // a mentioned again: b is now the one mentioned longest ago
  l.show('c', 4);
  const v = l.view();
  assert.deepEqual(v.expanded, ['a', 'c']);
  assert.deepEqual(v.rows, ['b']);
  assert.equal(v.newestId, 'c');
});

test('repeat of a collapsed card expands it last', () => {
  const l = mk();
  l.show('a', 1);
  l.show('b', 2);
  l.show('c', 3); // a collapsed
  assert.deepEqual(l.show('a', 4), { events: [] });
  const v = l.view();
  assert.deepEqual(v.expanded, ['c', 'a']);
  assert.deepEqual(v.rows, ['b']);
  assert.equal(v.newestId, 'a');
});

test('× emits collapsed with cardId and at', () => {
  const l = mk();
  l.show('a', 1);
  l.show('b', 2);
  const r = l.collapseByUser('a', 10);
  assert.deepEqual(r.events, [{ cardId: 'a', action: 'collapsed', at: 10 }]);
  assert.deepEqual(BC.contracts.check.CardUserEvent(r.events[0]), []);
  assert.deepEqual(l.view().expanded, ['b']);
  assert.deepEqual(l.view().rows, ['a']);
  assert.equal(l.view().newestId, 'b');
});

test('collapsing an unknown or already collapsed card does nothing', () => {
  const l = mk();
  l.show('a', 1);
  assert.deepEqual(l.collapseByUser('zzz', 2), { events: [] });
  l.collapseByUser('a', 3);
  assert.deepEqual(l.collapseByUser('a', 4), { events: [] });
  assert.equal(l.view().newestId, null);
});

test('click on a row emits expanded; a third expanded card collapses the earliest silently', () => {
  const l = mk();
  l.show('a', 1);
  l.show('b', 2);
  l.show('c', 3); // a collapsed; expanded b, c
  const r = l.expandByUser('a', 20);
  assert.deepEqual(r.events, [{ cardId: 'a', action: 'expanded', at: 20 }]);
  assert.deepEqual(BC.contracts.check.CardUserEvent(r.events[0]), []);
  const v = l.view();
  assert.deepEqual(v.expanded, ['c', 'a']);
  assert.deepEqual(v.rows, ['b']);
  assert.equal(v.newestId, 'a');
});

test('expanding an expanded or unknown card does nothing', () => {
  const l = mk();
  l.show('a', 1);
  assert.deepEqual(l.expandByUser('a', 2), { events: [] });
  assert.deepEqual(l.expandByUser('zzz', 2), { events: [] });
});

test('8 collapsed: 5 freshest rows, moreCount 3, showAllRows shows all', () => {
  const l = mk();
  // 10 cards: the last two stay expanded, 8 collapse in order c1..c8
  for (const [i, id] of ids(10).entries()) l.show(id, i + 1);
  let v = l.view();
  assert.deepEqual(v.expanded, ['c9', 'c10']);
  assert.deepEqual(v.rows, ['c8', 'c7', 'c6', 'c5', 'c4']);
  assert.equal(v.moreCount, 3);
  l.showAllRows();
  v = l.view();
  assert.deepEqual(v.rows, ['c8', 'c7', 'c6', 'c5', 'c4', 'c3', 'c2', 'c1']);
  assert.equal(v.moreCount, 0);
});

test('rows order by last activity, same timestamps still stable', () => {
  const l = mk();
  l.show('a', 5);
  l.show('b', 5);
  l.show('c', 5);
  l.show('d', 5); // a, b collapsed
  assert.deepEqual(l.view().rows, ['b', 'a']);
});

test('reset clears everything, including showAllRows', () => {
  const l = mk();
  for (const [i, id] of ids(9).entries()) l.show(id, i);
  l.showAllRows();
  l.reset();
  assert.deepEqual(l.view(), { expanded: [], rows: [], moreCount: 0, newestId: null });
  for (const [i, id] of ids(9).entries()) l.show(id, i);
  assert.equal(l.view().moreCount, 2);
});
