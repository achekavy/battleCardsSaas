// Card set loading and validation. Format: CardSet in docs/design/00-architecture.md.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const TITLE_MAX = 120;
  const BODY_MAX = 400;
  const BODY_MAX_LINES = 5;

  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isStr = (v) => typeof v === 'string' && v.length > 0;
  const isStrArray = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string');

  // Returns a list of problems; an empty list means the card set is valid.
  function validate(obj) {
    if (!isObj(obj)) return ['CardSet must be an object'];
    const errors = [];
    if (!isStr(obj.companyId)) errors.push('companyId must be a non-empty string');

    const competitorIds = new Set();
    if (!Array.isArray(obj.competitors)) {
      errors.push('competitors must be an array');
    } else {
      obj.competitors.forEach((c, i) => {
        const at = `competitors[${i}]`;
        if (!isObj(c)) return errors.push(`${at} must be an object`);
        if (!isStr(c.id)) errors.push(`${at}.id must be a non-empty string`);
        else if (competitorIds.has(c.id)) errors.push(`${at}.id "${c.id}" is not unique`);
        else competitorIds.add(c.id);
        if (!isStr(c.name)) errors.push(`${at}.name must be a non-empty string`);
        for (const f of ['aliases', 'blocked', 'featureKeywords']) {
          if (!isStrArray(c[f])) errors.push(`${at}.${f} must be an array of strings`);
        }
      });
    }

    if (!isObj(obj.topicKeywords)) {
      errors.push('topicKeywords must be an object');
    } else {
      for (const f of ['price', 'integrations']) {
        if (!isStrArray(obj.topicKeywords[f])) errors.push(`topicKeywords.${f} must be an array of strings`);
      }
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
        else if (!competitorIds.has(c.competitorId)) errors.push(`${at}.competitorId "${c.competitorId}" is not in competitors`);
        if (!BC.contracts.TOPICS.includes(c.topic)) {
          errors.push(`${at}.topic must be one of ${BC.contracts.TOPICS.join(' | ')}, got ${JSON.stringify(c.topic)}`);
        } else if (isStr(c.competitorId) && c.id !== `${c.competitorId}.${c.topic}`) {
          errors.push(`${at}.id must be "${c.competitorId}.${c.topic}", got ${JSON.stringify(c.id)}`);
        }
        if (typeof c.title !== 'string' || c.title.length < 1 || c.title.length > TITLE_MAX) {
          errors.push(`${at}.title must be 1-${TITLE_MAX} characters`);
        }
        if (typeof c.body !== 'string' || c.body.length < 1 || c.body.length > BODY_MAX) {
          errors.push(`${at}.body must be 1-${BODY_MAX} characters`);
        } else if (c.body.split('\n').length > BODY_MAX_LINES) {
          errors.push(`${at}.body must be at most ${BODY_MAX_LINES} lines`);
        }
      });
    }
    return errors;
  }

  let cached = null;

  // Loads data/cardset.json once; throws with the list of problems if the file is invalid.
  async function load() {
    if (cached) return cached;
    const response = await fetch(chrome.runtime.getURL('data/cardset.json'));
    if (!response.ok) throw new Error(`cardset.json: HTTP ${response.status}`);
    const data = await response.json();
    const errors = validate(data);
    if (errors.length) throw new Error(`cardset.json is invalid:\n- ${errors.join('\n- ')}`);
    cached = data;
    return cached;
  }

  BC.cardset = { validate, load };
})();
