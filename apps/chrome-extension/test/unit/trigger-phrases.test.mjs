import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadScripts, ROOT } from '../helpers/load-scripts.mjs';

// The 100 phrases of docs/prd/chrome-extension/03-trigger-phrases.md, run through BC.recognizer
// with the real card set. Design: docs/design/03-trigger.md, "Набор из 100 фраз: как устроен тест".
const BC = loadScripts([
  'extension/shared/contracts.js',
  'extension/background/cardset.js',
  'extension/background/recognizer.js',
]);
const CARDSET = JSON.parse(readFileSync(resolve(ROOT, 'extension/data/cardset.json'), 'utf8'));
const PRD = resolve(ROOT, '../../docs/prd/chrome-extension/03-trigger-phrases.md');
const HEADER = '| № | Кто | Что было до | Фраза | Ожидаем |';
const WHO = { 'Лид': 'lead', 'Менеджер': 'rep' };
const TOPICS = { 'Цена': 'price', 'Интеграции': 'integrations', 'Фича': 'feature', 'Кратко': 'summary' };
const MIN_MATCHED = 90;
// Phrases that do not match today: the lead retells in own words (design spike, task 3).
// Any other mismatch fails the test, so a dictionary change cannot quietly break a phrase that works.
const KNOWN_MISSES = [31, 73, 74, 75, 76, 77, 78, 79];

const T = 1000000; // the moment the phrase is heard
// "Что было до", by phrase number. Every other row has «—» in the PRD and no history.
const BEFORE = {
  81: [{ phrase: { track: 'lead', text: 'We use Optimove today.', at: T - 10000 } }],
  82: [{ phrase: { track: 'lead', text: 'We use Optimove today.', at: T - 40000 } }],
  83: [{ phrase: { track: 'lead', text: 'We also talked to Smartico and Mindbox.', at: T - 20000 } }],
  84: [{ phrase: { track: 'rep', text: 'Are you also looking at Optimove?', at: T - 5000 } }],
  86: [{ cardEvent: { cardId: 'optimove.price', action: 'collapsed', at: T - 60000 } }],
  87: [{ cardEvent: { cardId: 'optimove.price', action: 'collapsed', at: T - 180000 } }],
  88: [{ cardEvent: { cardId: 'optimove.price', action: 'collapsed', at: T - 60000 } }],
};

// Table rows of the PRD: { n, who, before, phrase, expected: sorted card ids }.
function readRows() {
  const rows = [];
  let inTable = false;
  for (const line of readFileSync(PRD, 'utf8').split('\n')) {
    if (line.trim() === HEADER) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    if (!line.startsWith('|')) {
      inTable = false;
      continue;
    }
    if (/^\|\s*-{3,}/.test(line)) continue; // separator row
    const cells = line.slice(1, line.lastIndexOf('|')).split('|').map((s) => s.trim());
    const [num, who, before, phrase, expected] = cells;
    if (cells.length !== 5 || !/^\d+$/.test(num) || !Object.hasOwn(WHO, who)) {
      throw new Error(`PRD row is not understood: ${line}`);
    }
    rows.push({
      n: Number(num),
      who: WHO[who],
      before,
      phrase,
      expected: expectedCards(expected, num),
    });
  }
  return rows;
}

// «Optimove · Цена» → ['optimove.price']; «—» → []. Text after « — » is a comment and is dropped.
function expectedCards(text, n) {
  if (text.startsWith('—')) return [];
  return text
    .split(' — ')[0]
    .split(' + ')
    .map((part) => {
      const [name, topic] = part.split(' · ').map((s) => s.trim());
      const competitor = CARDSET.competitors.find((c) => c.name.toLowerCase() === name?.toLowerCase());
      const topicId = TOPICS[topic];
      if (!competitor || !topicId) throw new Error(`row ${n}: cannot read the expected cards "${text}"`);
      return `${competitor.id}.${topicId}`;
    })
    .sort();
}

// Runs one phrase on a new engine: the history first, then the phrase. Returns the cards that are sent.
function run(row) {
  if (row.before !== '—' && !Object.hasOwn(BEFORE, row.n)) {
    throw new Error(`row ${row.n}: "Что было до" is not «—», but the test has no history for it`);
  }
  const engine = BC.recognizer.create(CARDSET);
  for (const step of BEFORE[row.n] ?? []) {
    if (step.phrase) engine.phrase(step.phrase);
    else engine.cardEvent(step.cardEvent);
  }
  const decision = engine.phrase({ track: row.who, text: row.phrase, at: T });
  return decision ? decision.cards.filter((c) => !c.skip).map((c) => c.cardId).sort() : [];
}

const show = (ids) => (ids.length ? ids.join(' + ') : '—');

test('the PRD table is read as 100 phrases in order', () => {
  const rows = readRows();
  assert.deepEqual(
    rows.map((r) => r.n),
    Array.from({ length: 100 }, (_, i) => i + 1),
  );
  // Parser sanity: a card, a two-card phrase, and a «—» with a comment after the dash.
  assert.deepEqual(rows[0].expected, ['optimove.price']);
  assert.deepEqual(rows[56].expected, ['optimove.summary', 'smartico.summary']); // 57
  assert.deepEqual(rows[81].expected, []); // 82: Optimove was named 40 s ago, outside the window
  // History in the test only for rows that have it in the PRD: renumbering must not move it to another phrase.
  for (const n of Object.keys(BEFORE)) {
    assert.notEqual(rows[n - 1].before, '—', `row ${n}: the test has history, but "Что было до" is «—»`);
  }
});

test('PRD 3 phrase set: at least 90 of 100 phrases give the expected cards', (t) => {
  const results = readRows().map((row) => {
    const got = run(row);
    return { ...row, got, ok: JSON.stringify(got) === JSON.stringify(row.expected) };
  });
  const matched = results.filter((r) => r.ok).length;
  t.diagnostic(`matched ${matched} of 100`);

  // In a phrase that must have no cards, not a single card may be sent.
  const extra = results.filter((r) => r.expected.length === 0 && r.got.length > 0);
  const mismatches = results
    .filter((r) => !r.ok)
    .map((r) => `${r.n}. "${r.phrase}"  expected: ${show(r.expected)}  got: ${show(r.got)}`);

  assert.ok(
    matched >= MIN_MATCHED && extra.length === 0,
    `matched ${matched} of 100 (need ${MIN_MATCHED}, and no cards where none expected). Mismatches:\n${mismatches.join('\n')}`,
  );
  const newMisses = results.filter((r) => !r.ok && !KNOWN_MISSES.includes(r.n)).map((r) => r.n);
  assert.deepEqual(newMisses, [], `phrases that matched before do not match now. Mismatches:\n${mismatches.join('\n')}`);
});
