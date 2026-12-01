// Card set loading and validation. Format: CardSet in docs/design/00-architecture.md.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isStr = (v) => typeof v === 'string' && v.length > 0;
  const hasText = (v) => typeof v === 'string' && v.trim().length > 0;
  // Words matched against speech (PRD 3): an empty or padded word would match the wrong phrases.
  const isWord = (v) => hasText(v) && v === v.trim();
  const isLowerWord = (v) => isWord(v) && v === v.toLowerCase();

  function checkWords(errors, at, list, lower) {
    if (!Array.isArray(list)) return errors.push(`${at} must be an array of strings`);
    list.forEach((w, i) => {
      if (!(lower ? isLowerWord(w) : isWord(w))) {
        errors.push(`${at}[${i}] must be a non-empty string without leading or trailing spaces${lower ? ', lowercase' : ''}, got ${JSON.stringify(w)}`);
      }
    });
  }

  // Returns a list of problems; an empty list means the card set is valid.
  function validate(obj) {
    if (!isObj(obj)) return ['CardSet must be an object'];
    const { CARD_TITLE_MAX, CARD_BODY_MAX, CARD_BODY_MAX_LINES } = BC.config;
    const errors = [];
    if (!isStr(obj.companyId)) errors.push('companyId must be a non-empty string');

    const competitorIds = new Set();
    const competitorsOk = Array.isArray(obj.competitors);
    if (!competitorsOk) {
      errors.push('competitors must be an array');
    } else {
      const aliasOwner = new Map(); // alias -> competitor id
      const blocked = new Set();
      obj.competitors.forEach((c, i) => {
        const at = `competitors[${i}]`;
        if (!isObj(c)) return errors.push(`${at} must be an object`);
        if (!isStr(c.id)) errors.push(`${at}.id must be a non-empty string`);
        else if (competitorIds.has(c.id)) errors.push(`${at}.id "${c.id}" is not unique`);
        else competitorIds.add(c.id);
        if (!isStr(c.name)) errors.push(`${at}.name must be a non-empty string`);
        checkWords(errors, `${at}.aliases`, c.aliases, true);
        checkWords(errors, `${at}.blocked`, c.blocked, true);
        checkWords(errors, `${at}.featureKeywords`, c.featureKeywords, false);
        if (Array.isArray(c.aliases)) {
          for (const a of c.aliases) {
            if (aliasOwner.has(a)) errors.push(`${at}.aliases: "${a}" is repeated (also in ${aliasOwner.get(a)})`);
            else aliasOwner.set(a, c.id);
          }
        }
        if (Array.isArray(c.blocked)) c.blocked.forEach((w) => blocked.add(w));
      });
      for (const [a, owner] of aliasOwner) {
        if (blocked.has(a)) errors.push(`alias "${a}" of ${owner} is also a blocked word`);
      }
    }

    if (!isObj(obj.topicKeywords)) {
      errors.push('topicKeywords must be an object');
    } else {
      for (const f of ['price', 'integrations']) checkWords(errors, `topicKeywords.${f}`, obj.topicKeywords[f], false);
    }

    const cardIds = new Set();
    if (!Array.isArray(obj.cards)) {
      errors.push('cards must be an array');
    } else {
      obj.cards.forEach((c, i) => {
        const at = `cards[${i}]`;
        if (!isObj(c)) return errors.push(`${at} must be an object`);
        if (!isStr(c.id)) errors.push(`${at}.id must be a non-empty string`);
        else if (cardIds.has(c.id)) errors.push(`${at}.id "${c.id}" is not unique`);
        else cardIds.add(c.id);
        if (!isStr(c.competitorId)) errors.push(`${at}.competitorId must be a non-empty string`);
        else if (competitorsOk && !competitorIds.has(c.competitorId)) {
          errors.push(`${at}.competitorId "${c.competitorId}" is not in competitors`);
        }
        if (!BC.contracts.TOPICS.includes(c.topic)) {
          errors.push(`${at}.topic must be one of ${BC.contracts.TOPICS.join(' | ')}, got ${JSON.stringify(c.topic)}`);
        } else if (isStr(c.competitorId) && c.id !== `${c.competitorId}.${c.topic}`) {
          errors.push(`${at}.id must be "${c.competitorId}.${c.topic}", got ${JSON.stringify(c.id)}`);
        }
        if (!hasText(c.title) || c.title.length > CARD_TITLE_MAX) {
          errors.push(`${at}.title must be 1-${CARD_TITLE_MAX} characters, not only spaces`);
        }
        if (!hasText(c.body) || c.body.length > CARD_BODY_MAX) {
          errors.push(`${at}.body must be 1-${CARD_BODY_MAX} characters, not only spaces`);
        } else if (c.body.trimEnd().split('\n').length > CARD_BODY_MAX_LINES) {
          errors.push(`${at}.body must be at most ${CARD_BODY_MAX_LINES} lines`);
        }
      });
    }
    return errors;
  }

  function deepFreeze(o) {
    if (o && typeof o === 'object' && !Object.isFrozen(o)) {
      Object.freeze(o);
      Object.values(o).forEach(deepFreeze);
    }
    return o;
  }

  async function fetchAndCheck() {
    const response = await fetch(chrome.runtime.getURL('data/cardset.json'));
    if (!response.ok) throw new Error(`cardset.json: HTTP ${response.status}`);
    let data;
    try {
      data = await response.json();
    } catch (e) {
      throw new Error(`cardset.json: invalid JSON: ${e.message}`);
    }
    const errors = validate(data);
    if (errors.length) throw new Error(`cardset.json is invalid:\n- ${errors.join('\n- ')}`);
    return deepFreeze(data);
  }

  let loading = null;

  // Loads data/cardset.json once and returns the same frozen object to every caller.
  // Throws with the list of problems if the file is invalid; a failure is not cached.
  function load() {
    if (!loading) {
      loading = fetchAndCheck().catch((e) => {
        loading = null;
        throw e;
      });
    }
    return loading;
  }

  BC.cardset = { validate, load };
})();
