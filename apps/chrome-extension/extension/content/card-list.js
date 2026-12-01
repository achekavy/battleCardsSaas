// Card list rules, no DOM. Rules: docs/design/01-hint-display.md, "Список карточек".
// `now` goes only into CardUserEvent.at; the order of cards follows the order of calls.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  BC.cardList = {
    create() {
      // cardId -> { expanded, expandSeq, activeSeq }.
      // expandSeq: when the card was expanded, sets its place on screen.
      // activeSeq: last activity, the card came (again) or the manager expanded it.
      const cards = new Map();
      let seq = 0;
      let showAll = false;

      const expandedCards = () => [...cards.entries()].filter(([, c]) => c.expanded);

      function expand(cardId) {
        const n = ++seq;
        cards.set(cardId, { expanded: true, expandSeq: n, activeSeq: n });
        // More than MAX_EXPANDED: collapse the one with the oldest last activity.
        // Not a user action: no event.
        const expanded = expandedCards().sort((a, b) => a[1].activeSeq - b[1].activeSeq);
        while (expanded.length > BC.config.MAX_EXPANDED) expanded.shift()[1].expanded = false;
      }

      return {
        // A new or collapsed card is expanded and goes last. An already expanded card keeps
        // its place and only becomes the most recently active.
        show(cardId) {
          const card = cards.get(cardId);
          if (card && card.expanded) card.activeSeq = ++seq;
          else expand(cardId);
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
          expand(cardId);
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
        // newestId: the most recently active expanded card (gets the colored stripe).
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
