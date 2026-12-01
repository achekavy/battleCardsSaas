// Test cards with delay: PRD 1, "Тестовый вызов подсказок". Cards go the same way recognition will send them.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const MAX_DELAY_MS = 10000;

  // Checks the ids, then after delayMs sends a ShowCard for each card, in order.
  // Resolves once the cards are scheduled; throws if an id or the delay is wrong.
  async function showCards({ cardIds, delayMs }) {
    if (!Array.isArray(cardIds) || cardIds.length === 0) throw new Error('cardIds must be a non-empty array');
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > MAX_DELAY_MS) {
      throw new Error(`delayMs must be an integer 0-${MAX_DELAY_MS}`);
    }
    const known = new Set((await BC.cardset.load()).cards.map((c) => c.id));
    const unknown = cardIds.filter((id) => !known.has(id));
    if (unknown.length) throw new Error(`unknown card id: ${unknown.map((id) => JSON.stringify(id)).join(', ')}`);

    const ids = [...cardIds];
    setTimeout(async () => {
      try {
        for (const cardId of ids) {
          await BC.router.deliverShowCard(BC.contracts.makeShowCard({ cardId, source: 'test' }));
        }
      } catch (e) {
        console.error('BC testMenu: sending cards failed', e);
      }
    }, delayMs);
  }

  BC.testMenu = { showCards };
})();
