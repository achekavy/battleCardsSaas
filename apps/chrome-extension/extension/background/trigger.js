// Trigger wiring of the service worker (PRD 3): takes the lead's finished phrases from the transcript,
// asks the rules in recognizer.js what to show, sends the cards through the router and writes the journal.
// Design: docs/design/03-trigger.md, "trigger.js" and "Журнал".
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  // Final segments of each track since its last UtteranceEnd: [{text, endMs}].
  let pending = { lead: [], rep: [] };
  let engine = null;
  // Decisions, card sends and resets run one at a time, in the order the events came.
  let queue = Promise.resolve();
  // Grows with every session change. A phrase queued before the change belongs to the old call: it is dropped.
  let generation = 0;
  // Final segments said before the session that is on now are dropped: after a stop or a switch to another call
  // the hidden page still sends the old call's last words (audio-control.js, turnOff). Infinity: the session is off.
  // 0 until the first change: after a restart of the worker mid-call the phrases of the call that is on are kept.
  let since = 0;

  function enqueue(job) {
    queue = queue.then(job).catch((e) => console.error('BC trigger: step failed', e));
  }

  function log(type, data) {
    BC.diagLog.append([{ t: Date.now(), type, data }], 'sw');
  }

  // The rules need the card set. A failed load is logged and retried by the next phrase (load() does not cache failures).
  async function engineOrLog() {
    try {
      if (!engine) engine = BC.recognizer.create(await BC.cardset.load());
      return engine;
    } catch (e) {
      log('trigger/error', { error: String(e?.message || e) });
      return null;
    }
  }

  // One finished phrase of a track. The text is the phrase as heard; it goes to the journal and to ShowCard only.
  // gen: the session generation the phrase belongs to; no card goes to another call.
  async function decide({ track, text, at, endMs }, gen) {
    const eng = await engineOrLog();
    if (!eng) return;
    const decision = eng.phrase({ track, text, at });
    if (!decision) return; // not the lead, or no words: nothing to show, nothing to log

    // The call the phrase was said in. session.get() waits for the session changes already queued, and each
    // announces itself before it ends, so `generation` is up to date here. The router then sends only to this call.
    const session = await BC.session.get();
    const callId = gen === generation && session.state === 'on' ? session.callId : null;

    let sentAt = null; // Date.now() before the first card goes out; stays null when no card is sent
    const cards = [];
    for (const card of decision.cards) {
      if (card.skip) {
        cards.push({ cardId: card.cardId, result: card.skip });
        continue;
      }
      if (sentAt === null) sentAt = Date.now();
      const reason = { phrase: text, competitorId: card.competitorId, topic: card.topic };
      const shown = await BC.router.deliverShowCard(
        BC.contracts.makeShowCard({ cardId: card.cardId, source: 'trigger', reason }),
        { callId },
      );
      cards.push({ cardId: card.cardId, result: shown ? 'shown' : 'not_delivered' });
    }

    const data = {
      phrase: text,
      at,
      lagMs: sentAt === null ? null : sentAt - endMs,
      competitors: decision.competitors,
      topics: decision.topics,
      cards,
    };
    if (decision.none !== undefined) data.none = decision.none;
    log('trigger/decision', data);
  }

  function onTranscript(type, payload) {
    if (type === BC.MSG.TRANSCRIPT_SEGMENT) {
      if (payload.isFinal && payload.endMs >= since) pending[payload.track].push({ text: payload.text, endMs: payload.endMs });
      return; // drafts are ignored: only final segments make a phrase
    }
    if (type === BC.MSG.UTTERANCE_END) {
      const items = pending[payload.track];
      pending[payload.track] = [];
      const text = items
        .map((item) => item.text)
        .join(' ')
        .trim();
      if (text === '') return;
      const endMs = items[items.length - 1].endMs;
      const gen = generation;
      enqueue(() => (gen === generation ? decide({ track: payload.track, text, at: payload.at, endMs }, gen) : undefined));
    }
  }

  // The window reports what the manager did with a card; the router has already checked and logged it.
  function onCardUserEvent(ev) {
    enqueue(async () => {
      const eng = await engineOrLog();
      if (eng) eng.cardEvent(ev);
    });
  }

  // Any change of the session (on, off, replaced call) forgets the phrases and the mentions of the old call.
  function onSessionChange(_publicState, full) {
    generation += 1;
    since = full.state === 'on' ? full.startedAt : Infinity;
    pending = { lead: [], rep: [] };
    enqueue(async () => {
      if (engine) engine.reset();
    });
  }

  // Called by router.start(). Subscribes synchronously: the service worker must have its listeners at once.
  function start() {
    BC.transcript.subscribe(onTranscript);
    BC.session.onChange(onSessionChange);
  }

  BC.trigger = { start, onCardUserEvent };
})();
