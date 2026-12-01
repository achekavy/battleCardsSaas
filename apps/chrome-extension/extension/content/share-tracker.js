// ShareState from the interception's snapshots, with the self-check (task 6).
// Rules: docs/design/01-hint-display.md, "ShareState: как считаем". No chrome.* here.
// When in doubt the answer is "unknown": hints stay hidden.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  // A snapshot we cannot read counts as an unknown live picture.
  const UNREADABLE = Object.freeze({ pending: 0, tracks: Object.freeze([{ surface: 'unknown', live: true }]) });

  function readSnapshot(data) {
    if (!data || typeof data !== 'object') return UNREADABLE;
    const { pending, tracks } = data;
    if (!Number.isInteger(pending) || pending < 0 || !Array.isArray(tracks)) return UNREADABLE;
    const out = [];
    for (const t of tracks) {
      if (!t || typeof t !== 'object') return UNREADABLE;
      out.push({ surface: typeof t.surface === 'string' ? t.surface : 'unknown', live: t.live !== false });
    }
    return { pending, tracks: out };
  }

  function create({ now = Date.now, readyTimeoutMs = BC.config.READY_TIMEOUT_MS } = {}) {
    const startedAt = now();
    const frames = new Map(); // frameKey -> last readable snapshot
    const subscribers = new Set();
    let ready = false; // the top frame said main/ready with hooks.gdm: true
    let broken = false; // final until the tab reloads
    let current = { state: 'unknown', at: startedAt };

    function status() {
      if (!broken && !ready && now() - startedAt >= readyTimeoutMs) broken = true;
      if (broken) return 'broken';
      return ready ? 'ok' : 'starting';
    }

    function compute() {
      if (status() !== 'ok') return 'unknown';
      const live = new Set();
      let pending = 0;
      for (const snap of frames.values()) {
        pending += snap.pending;
        for (const t of snap.tracks) if (t.live) live.add(t.surface);
      }
      if (live.has('monitor')) return 'screen';
      if (live.has('window')) return 'window';
      for (const s of live) if (s !== 'browser') return 'unknown';
      if (pending > 0) return 'choosing';
      if (live.has('browser')) return 'tab';
      return 'none';
    }

    function update() {
      const state = compute();
      if (state === current.state) return;
      current = { state, at: now() };
      for (const fn of [...subscribers]) {
        try {
          fn({ ...current });
        } catch (_) {
          /* one subscriber's error must not stop the others */
        }
      }
    }

    return {
      onReady(frameKey, { frame, hooks } = {}) {
        if (frame === 'top') {
          status(); // latches broken first: a main/ready later than readyTimeoutMs does not count
          if (hooks && hooks.gdm === true) ready = true;
          else broken = true; // the top frame's interception is not in place
        }
        update();
      },
      onSnapshot(frameKey, data) {
        frames.set(frameKey, readSnapshot(data));
        update();
      },
      onHookLost() {
        broken = true;
        update();
      },
      // The controller calls it once a second: the 3 s wait for main/ready runs out here.
      tick() {
        update();
      },
      current() {
        return { ...current };
      },
      isReliable() {
        return status() === 'ok';
      },
      trackingStatus() {
        return status();
      },
      // fn(ShareState) is called only when state changes. Returns unsubscribe.
      subscribe(fn) {
        subscribers.add(fn);
        return () => subscribers.delete(fn);
      },
    };
  }

  BC.shareTracker = { create };
})();
