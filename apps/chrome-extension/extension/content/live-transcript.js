// In-memory utterances for one call, in order of their first nonempty segments.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  function create() {
    const utterances = new Map();
    const drafts = new Map();
    let nextId = 1;

    function accept({ track, text, isFinal, startMs }) {
      const draft = drafts.get(track);
      if (!text.trim()) {
        if (!draft) return null;
        drafts.delete(track);
        utterances.delete(draft.id);
        return { type: 'remove', id: draft.id };
      }

      const utterance = draft
        ? { ...draft, text }
        : { id: nextId++, track, at: startMs, text };
      utterances.set(utterance.id, utterance);
      if (isFinal) drafts.delete(track);
      else drafts.set(track, utterance);
      return { type: 'upsert', utterance: { ...utterance } };
    }

    function snapshot() {
      return Array.from(utterances.values(), (utterance) => ({ ...utterance }));
    }

    function reset() {
      utterances.clear();
      drafts.clear();
      nextId = 1;
    }

    return { accept, snapshot, reset };
  }

  BC.liveTranscript = { create };
})();
