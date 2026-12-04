// Trigger rules: which cards to show for one finished phrase of the lead. Design: docs/design/03-trigger.md.
// No chrome.*, no Date.now(), no timers: time comes in as a parameter, so the rules run in plain Node tests.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  // " optimove is cheaper " — see docs/design/03-trigger.md, "Как сравниваем слова". '' when there are no words.
  function normalize(text) {
    const words = String(text)
      .toLowerCase()
      .replace(/[‘’]/g, "'")
      .replace(/'s(?![a-z0-9])/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    return words === '' ? '' : ` ${words} `;
  }

  // Dictionary words as written in the card set, with their normalized form. A word without letters
  // or digits would occur in every phrase, so it is dropped.
  function prepare(words) {
    return words.map((word) => ({ word, norm: normalize(word) })).filter((e) => e.norm !== '');
  }

  // The entry that occurs earliest in the normalized phrase: { word, pos } with pos its position,
  // or null. Equal positions keep the dictionary order.
  function earliest(norm, entries) {
    let best = null;
    for (const e of entries) {
      const pos = norm.indexOf(e.norm);
      if (pos !== -1 && (best === null || pos < best.pos)) best = { word: e.word, pos };
    }
    return best;
  }

  const cardRef = (competitorId, topic) => ({ cardId: `${competitorId}.${topic}`, competitorId, topic });

  BC.recognizer = {
    normalize,

    // cardset: a valid CardSet. Dictionaries are normalized once, here.
    create(cardset) {
      const { TRIGGER_CONTEXT_MS, TRIGGER_COLLAPSE_MS } = BC.config;
      const competitors = cardset.competitors.map((c) => ({
        id: c.id,
        aliases: prepare(c.aliases),
        features: prepare(c.featureKeywords),
      }));
      const price = prepare(cardset.topicKeywords.price);
      const integrations = prepare(cardset.topicKeywords.integrations);
      const cardIds = new Set(cardset.cards.map((c) => c.id));
      const mentions = new Map(); // competitorId -> at of the last time the lead named it
      const collapsedAt = new Map(); // cardId -> at of the last collapse by the manager

      return {
        // Decision for one finished phrase, or null (not the lead, or no words). Updates the mentions.
        phrase({ track, text, at }) {
          if (track !== 'lead') return null;
          const norm = normalize(text);
          if (norm === '') return null;

          // Common topics: price and integrations belong to every competitor the phrase names.
          const priceHit = earliest(norm, price);
          const integrationsHit = earliest(norm, integrations);
          const topics = [];
          if (priceHit) topics.push({ topic: 'price', word: priceHit.word });
          if (integrationsHit) topics.push({ topic: 'integrations', word: integrationsHit.word });
          // Feature topics are found for every competitor, named or not; only its own feature counts.
          const featureHits = new Map();
          for (const c of competitors) {
            const hit = earliest(norm, c.features);
            if (!hit) continue;
            featureHits.set(c.id, hit);
            topics.push({ topic: 'feature', competitorId: c.id, word: hit.word });
          }
          const topicCards = (competitorId) => {
            const refs = [];
            if (priceHit) refs.push(cardRef(competitorId, 'price'));
            if (integrationsHit) refs.push(cardRef(competitorId, 'integrations'));
            if (featureHits.has(competitorId)) refs.push(cardRef(competitorId, 'feature'));
            return refs;
          };

          let competitorsOut;
          let candidates;
          const named = [];
          for (const c of competitors) {
            const hit = earliest(norm, c.aliases);
            if (hit) named.push({ id: c.id, word: hit.word, pos: hit.pos });
          }

          if (named.length > 0) {
            // Rule A: the topic belongs only to the competitors named in this phrase.
            named.sort((a, b) => a.pos - b.pos);
            competitorsOut = named.map((n) => ({ id: n.id, from: 'phrase', word: n.word }));
            candidates = [];
            for (const n of named) {
              // Re-insert, not just update: equal times keep the Map order, which must be the phrase order (decision 9).
              mentions.delete(n.id);
              mentions.set(n.id, at);
              const own = topicCards(n.id);
              candidates.push(...(own.length > 0 ? own : [cardRef(n.id, 'summary')]));
            }
          } else {
            // No competitor in the phrase: the ones named in the last 30 seconds, from the oldest to the newest.
            const recent = [...mentions]
              .filter(([, mentionAt]) => mentionAt >= at - TRIGGER_CONTEXT_MS)
              .sort((a, b) => a[1] - b[1]);
            competitorsOut = recent.map(([id, mentionAt]) => ({ id, from: 'context', agoMs: at - mentionAt }));
            candidates = recent.flatMap(([id]) => topicCards(id));
          }

          const cards = candidates.map((ref) => {
            const collapse = collapsedAt.get(ref.cardId);
            if (collapse !== undefined && at - collapse < TRIGGER_COLLAPSE_MS) return { ...ref, skip: 'collapsed' };
            if (!cardIds.has(ref.cardId)) return { ...ref, skip: 'no_card' };
            return ref;
          });

          const decision = { phrase: text, at, competitors: competitorsOut, topics, cards };
          if (cards.length === 0) decision.none = competitorsOut.length === 0 ? 'no_competitor' : 'no_topic';
          return decision;
        },

        // CardUserEvent from the window: 'collapsed' starts the block, 'expanded' lifts it.
        cardEvent({ cardId, action, at }) {
          if (action === 'collapsed') collapsedAt.set(cardId, at);
          else if (action === 'expanded') collapsedAt.delete(cardId);
        },

        // Forget the mentions and the collapses.
        reset() {
          mentions.clear();
          collapsedAt.clear();
        },
      };
    },
  };
})();
