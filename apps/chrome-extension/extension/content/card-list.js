// Card list rules, no DOM. Rules: docs/design/01-hint-display.md, "Список карточек".
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  BC.cardList = {
    create() {
      // cardId -> { expanded, expandSeq, activeSeq, activeAt }.
      // Sequence numbers give a stable order even when two events share a timestamp.
      const cards = new Map();
      let seq = 0;
      let showAll = false;

      const expandedCards = () => [...cards.entries()].filter(([, c]) => c.expanded);

      function expand(cardId, now) {
        const n = ++seq;
        const card = cards.get(cardId) || {};
        Object.assign(card, { expanded: true, expandSeq: n, activeSeq: n, activeAt: now });
        cards.set(cardId, card);
        // More than MAX_EXPANDED: collapse the earliest expanded one. Not a user action: no event.
        const expanded = expandedCards().sort((a, b) => a[1].expandSeq - b[1].expandSeq);
        while (expanded.length > BC.config.MAX_EXPANDED) expanded.shift()[1].expanded = false;
      }

      return {
        // A new or collapsed card is expanded and goes last. An already expanded card keeps
        // its place and only becomes the newest.
        show(cardId, now) {
          const card = cards.get(cardId);
          if (card && card.expanded) {
            card.activeSeq = ++seq;
            card.activeAt = now;
          } else {
            expand(cardId, now);
          }
          return { events: [] };
        },

        collapseByUser(cardId, now) {
          const card = cards.get(cardId);
          if (!card || !card.expanded) return { events: [] };
          card.expanded = false;
          return { events: [{ cardId, action: 'collapsed', at: now }] };
        },

        expandByUser(cardId, now) {
          const card = cards.get(cardId);
          if (!card || card.expanded) return { events: [] };
          expand(cardId, now);
          return { events: [{ cardId, action: 'expanded', at: now }] };
        },

        showAllRows() {
          showAll = true;
        },

        reset() {
          cards.clear();
          seq = 0;
          showAll = false;
        },

        // expanded: top to bottom; rows: collapsed, freshest first (at most MAX_ROWS until showAllRows);
        // newestId: the expanded card that came or was expanded last (gets the colored stripe).
        view() {
          const expanded = expandedCards().sort((a, b) => a[1].expandSeq - b[1].expandSeq);
          const collapsed = [...cards.entries()]
            .filter(([, c]) => !c.expanded)
            .sort((a, b) => b[1].activeSeq - a[1].activeSeq)
            .map(([id]) => id);
          const rows = showAll ? collapsed : collapsed.slice(0, BC.config.MAX_ROWS);
          const newest = expanded.slice().sort((a, b) => b[1].activeSeq - a[1].activeSeq)[0];
          return {
            expanded: expanded.map(([id]) => id),
            rows,
            moreCount: collapsed.length - rows.length,
            newestId: newest ? newest[0] : null,
          };
        },
      };
    },
  };
})();
