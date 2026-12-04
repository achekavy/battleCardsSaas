// Interception inside Meet's own code: page (MAIN) world, every frame of meet.google.com, document_start.
// - Wraps getDisplayMedia() to learn when Meet asks for the screen, what is shared and when it ends.
// - Gate: holds the picture of a window or the entire screen until the content script says our hint
//   window is closed, so the first frames Meet sends cannot contain it. Tab pictures are never held.
// - Self-check: reports once if someone replaced the wrapper.
// - Top frame only: RTCPeerConnection states, a language independent "in a call" signal.
// - Top frame only: is Meet sending the microphone (mic/state), read from its audio tracks and senders.
// Messages: docs/design/01-hint-display.md, "Перехват ↔ контент-скрипт". Lives in Meet's world:
// no BC, no chrome.*, no globals except the hidden run-once flag. Wrappers never throw their own errors.
(() => {
  'use strict';

  const FLAG = '__bcHintsMain';
  if (window[FLAG]) return;
  try {
    Object.defineProperty(window, FLAG, { value: true }); // non-enumerable
  } catch (_) {
    /* run anyway */
  }

  const TAG = '__bcHints';
  const MEET_ORIGIN = 'https://meet.google.com';
  // Gate constants (design, "Гейт"): wait for gate/ack this long, then hand the picture over anyway...
  const GATE_ACK_TIMEOUT_MS = 500;
  // ...and after the window was closed (or no answer came) wait this long before handing it over.
  const GATE_AFTER_CLOSE_MS = 250;
  const TRACK_POLL_MS = 250; // track.stop() fires no "ended"
  const SELF_CHECK_MS = 3000;
  // pc.close() fires no events. 1 s: leaving the call is noticed within 1 + LEFT_CONFIRM_MS + 1 (tick) = 4.5 s.
  const PC_POLL_MS = 1000;

  const IS_TOP = window === window.top;
  const FRAME = IS_TOP ? 'top' : 'sub';
  const FRAME_KEY = Math.random().toString(36).slice(2, 10);

  // From a nested frame messages go to the top frame, where the content script lives.
  function post(type, data) {
    try {
      window.top.postMessage({ [TAG]: 1, from: 'main', frameKey: FRAME_KEY, frame: FRAME, type, data }, MEET_ORIGIN);
    } catch (_) {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------------------
  // Screen sharing
  // ---------------------------------------------------------------------------
  const MD = window.MediaDevices;
  const origGetDisplayMedia = MD && MD.prototype && MD.prototype.getDisplayMedia;
  const tracks = new Map(); // live display video track -> { key, surface }
  const ackWaiters = new Map(); // gate id -> release(closedWindow)
  const heldControllers = new WeakSet(); // CaptureControllers whose picture the gate delayed
  let pending = 0; // getDisplayMedia calls waiting for the manager's choice
  let trackSeq = 0;
  let gateSeq = 0;
  let pollTimer = null;

  function surfaceOf(track) {
    try {
      return track.getSettings().displaySurface || 'unknown';
    } catch (_) {
      return 'unknown';
    }
  }

  function postSnapshot() {
    const list = [];
    for (const [track, info] of tracks) list.push({ key: info.key, surface: info.surface, live: track.readyState === 'live' });
    post('share/snapshot', { pending, tracks: list });
  }

  // Returns true if the track was not tracked before.
  function addTrack(track, surface) {
    if (!track || track.kind !== 'video' || tracks.has(track)) return false;
    tracks.set(track, { key: ++trackSeq, surface });
    track.addEventListener('ended', checkTracks);
    if (!pollTimer) pollTimer = setInterval(checkTracks, TRACK_POLL_MS);
    return true;
  }

  // Drops ended tracks, notices a source switched on the fly; posts a snapshot if anything changed.
  function checkTracks() {
    try {
      let changed = false;
      for (const [track, info] of tracks) {
        if (track.readyState !== 'live') {
          tracks.delete(track);
          changed = true;
          continue;
        }
        const surface = surfaceOf(track);
        if (surface !== info.surface) {
          info.surface = surface;
          changed = true;
        }
      }
      if (tracks.size === 0 && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (changed) postSnapshot();
    } catch (_) {
      /* ignore */
    }
  }

  // Resolves when Meet may get the picture: right after gate/ack {closedWindow: false};
  // GATE_AFTER_CLOSE_MS after gate/ack {closedWindow: true} or after GATE_ACK_TIMEOUT_MS without an answer.
  function passGate(id) {
    return new Promise((resolve) => {
      const release = (closedWindow) => {
        clearTimeout(timer);
        ackWaiters.delete(id);
        if (closedWindow === false) resolve();
        else setTimeout(resolve, GATE_AFTER_CLOSE_MS);
      };
      const timer = setTimeout(() => release(undefined), GATE_ACK_TIMEOUT_MS);
      ackWaiters.set(id, release);
    });
  }

  function holdController(options) {
    try {
      if (options && options.controller) heldControllers.add(options.controller);
    } catch (_) {
      /* ignore */
    }
  }

  let wrappedGetDisplayMedia = null;
  if (typeof origGetDisplayMedia === 'function') {
    wrappedGetDisplayMedia = function getDisplayMedia(...args) {
      pending++;
      postSnapshot();
      let promise;
      try {
        promise = origGetDisplayMedia.apply(this, args);
      } catch (e) {
        pending--;
        postSnapshot();
        throw e;
      }
      return promise.then(
        async (stream) => {
          // Not a tab, or nothing to tell -> hold the picture. Unknown counts as "not a tab".
          let gateSurface = 'unknown';
          try {
            const video = stream.getVideoTracks();
            const surfaces = video.map(surfaceOf);
            video.forEach((track, i) => addTrack(track, surfaces[i]));
            gateSurface = video.length ? surfaces.find((s) => s !== 'browser') || null : 'unknown';
          } catch (_) {
            /* hold */
          }
          try {
            if (IS_TOP) stream.getAudioTracks().forEach(rememberShareAudio);
          } catch (_) {
            /* ignore: the microphone poll only */
          }
          pending--;
          if (!gateSurface) {
            postSnapshot();
            return stream;
          }
          holdController(args[0]);
          const id = `${FRAME_KEY}-${++gateSeq}`;
          const gate = passGate(id);
          post('gate/request', { id, surface: gateSurface });
          postSnapshot();
          await gate;
          return stream;
        },
        (err) => {
          pending--;
          postSnapshot();
          throw err;
        }
      );
    };
    MD.prototype.getDisplayMedia = wrappedGetDisplayMedia;
  }

  // Clones of a display track keep showing the screen, so they are tracked too.
  const MST = window.MediaStreamTrack;
  if (MST && MST.prototype && typeof MST.prototype.clone === 'function' && typeof MST.prototype.stop === 'function') {
    const origTrackClone = MST.prototype.clone;
    MST.prototype.clone = function clone(...args) {
      const copy = origTrackClone.apply(this, args);
      try {
        const info = tracks.get(this);
        if (info && addTrack(copy, info.surface)) postSnapshot();
      } catch (_) {
        /* ignore */
      }
      return copy;
    };
    const origTrackStop = MST.prototype.stop;
    MST.prototype.stop = function stop(...args) {
      const result = origTrackStop.apply(this, args);
      if (tracks.has(this)) checkTracks(); // readyState is "ended" right after stop()
      return result;
    };
  }

  const MS = window.MediaStream;
  if (MS && MS.prototype && typeof MS.prototype.clone === 'function') {
    const origStreamClone = MS.prototype.clone;
    MS.prototype.clone = function clone(...args) {
      const copy = origStreamClone.apply(this, args);
      try {
        const from = this.getVideoTracks();
        const to = copy.getVideoTracks();
        let added = false;
        for (let i = 0; i < Math.min(from.length, to.length); i++) {
          const info = tracks.get(from[i]);
          if (info && addTrack(to[i], info.surface)) added = true;
        }
        if (added) postSnapshot();
      } catch (_) {
        /* ignore */
      }
      return copy;
    };
  }

  // The gate delays the picture, so Meet calls setFocusBehavior() after Chrome's window for it
  // has closed and gets InvalidStateError. Swallow only that, only for controllers we held.
  const CC = window.CaptureController;
  const origSetFocusBehavior = CC && CC.prototype && CC.prototype.setFocusBehavior;
  if (typeof origSetFocusBehavior === 'function') {
    CC.prototype.setFocusBehavior = function setFocusBehavior(...args) {
      try {
        return origSetFocusBehavior.apply(this, args);
      } catch (e) {
        if (e && e.name === 'InvalidStateError' && heldControllers.has(this)) return undefined;
        throw e;
      }
    };
  }

  function gdmHookInPlace() {
    try {
      return (
        !!wrappedGetDisplayMedia &&
        MD.prototype.getDisplayMedia === wrappedGetDisplayMedia &&
        (!navigator.mediaDevices || navigator.mediaDevices.getDisplayMedia === wrappedGetDisplayMedia)
      );
    } catch (_) {
      return false;
    }
  }

  if (wrappedGetDisplayMedia) {
    const selfCheck = setInterval(() => {
      if (gdmHookInPlace()) return;
      clearInterval(selfCheck);
      post('hook/lost', {});
    }, SELF_CHECK_MS);
  }

  // ---------------------------------------------------------------------------
  // Call state: RTCPeerConnection, top frame only
  // ---------------------------------------------------------------------------
  const pcs = new Set(); // open RTCPeerConnections of the call, for the microphone poll
  let pcHooked = false;
  if (IS_TOP && typeof window.RTCPeerConnection === 'function') {
    const OrigPC = window.RTCPeerConnection;
    let lastKey = '';
    let pcTimer = null;
    const reportPcs = () => {
      try {
        let connected = 0;
        let total = 0;
        for (const pc of pcs) {
          if (pc.connectionState === 'closed' || pc.signalingState === 'closed') {
            pcs.delete(pc);
            continue;
          }
          total++;
          const ice = pc.iceConnectionState;
          if (pc.connectionState === 'connected' || ice === 'connected' || ice === 'completed') connected++;
        }
        if (pcs.size === 0 && pcTimer) {
          clearInterval(pcTimer);
          pcTimer = null;
        }
        const key = `${connected}/${total}`;
        if (key !== lastKey) {
          lastKey = key;
          post('call/pc', { connected, total });
        }
      } catch (_) {
        /* ignore */
      }
    };
    try {
      const Proxied = new Proxy(OrigPC, {
        construct(target, args, newTarget) {
          const pc = Reflect.construct(target, args, newTarget);
          try {
            pcs.add(pc);
            pc.addEventListener('connectionstatechange', reportPcs);
            pc.addEventListener('iceconnectionstatechange', reportPcs);
            if (!pcTimer) pcTimer = setInterval(reportPcs, PC_POLL_MS);
          } catch (_) {
            /* ignore */
          }
          reportPcs();
          return pc;
        },
      });
      window.RTCPeerConnection = Proxied;
      if (window.webkitRTCPeerConnection === OrigPC) window.webkitRTCPeerConnection = Proxied;
      pcHooked = true;
    } catch (_) {
      /* not hooked: main/ready says so */
    }
  }

  // ---------------------------------------------------------------------------
  // Microphone (top frame): is Meet sending the microphone to the call?
  // Sending = a live, enabled audio sender in an open connection AND a live, enabled Meet microphone track.
  // Both must hold: Meet may keep the track but stop sending it (replaceTrack(null)), or disable it.
  // The audio of a shared tab (getDisplayMedia) is not the microphone: its sender does not count, or a muted
  // manager who shares a tab with sound would be heard.
  // ---------------------------------------------------------------------------
  const MIC_POLL_MS = 500;
  const micRefs = new Set(); // WeakRef to each audio track Meet got from getUserMedia and to its clone()s
  const shareAudioRefs = new Set(); // WeakRef to each audio track from getDisplayMedia and to its clone()s

  function hasRef(refs, track) {
    try {
      for (const ref of refs) if (ref.deref() === track) return true;
    } catch (_) {
      /* ignore */
    }
    return false;
  }

  function addRef(refs, track) {
    try {
      if (track && track.kind === 'audio' && !hasRef(refs, track)) refs.add(new WeakRef(track));
    } catch (_) {
      /* ignore */
    }
  }

  const isMicTrack = (track) => hasRef(micRefs, track);
  const rememberMic = (track) => addRef(micRefs, track);
  const isShareAudio = (track) => hasRef(shareAudioRefs, track);
  function rememberShareAudio(track) {
    addRef(shareAudioRefs, track);
  }

  let micKey = null; // last posted state: mic/state goes only on a change

  function micPoll() {
    try {
      const mics = [];
      let label = '';
      for (const ref of micRefs) {
        const t = ref.deref();
        if (!t) {
          micRefs.delete(ref);
          continue;
        }
        mics.push({ enabled: t.enabled, readyState: t.readyState });
        if (!label && t.enabled && t.readyState === 'live') label = t.label || '';
      }
      for (const ref of shareAudioRefs) if (!ref.deref()) shareAudioRefs.delete(ref);
      const senders = [];
      for (const pc of pcs) {
        if (pc.connectionState === 'closed' || pc.signalingState === 'closed') {
          pcs.delete(pc);
          continue;
        }
        for (const sender of pc.getSenders()) {
          const t = sender.track;
          if (!t || t.kind !== 'audio') continue;
          senders.push({ enabled: t.enabled, readyState: t.readyState, isMeetMic: isMicTrack(t), isShare: isShareAudio(t) });
        }
      }
      const sending =
        senders.some((s) => s.enabled && s.readyState === 'live' && !s.isShare) &&
        mics.some((m) => m.enabled && m.readyState === 'live');
      const key = `${sending}|${label}`;
      if (key === micKey) return;
      micKey = key;
      post('mic/state', { sending, label, detail: { senders, mics } });
    } catch (_) {
      /* ignore */
    }
  }

  if (IS_TOP) {
    // The same stream goes back to Meet: only the audio tracks are noted on the way.
    const origGetUserMedia = MD && MD.prototype && MD.prototype.getUserMedia;
    if (typeof origGetUserMedia === 'function') {
      MD.prototype.getUserMedia = function getUserMedia(...args) {
        return origGetUserMedia.apply(this, args).then((stream) => {
          try {
            stream.getAudioTracks().forEach(rememberMic);
          } catch (_) {
            /* ignore */
          }
          return stream;
        });
      };
    }
    if (MST && MST.prototype && typeof MST.prototype.clone === 'function') {
      const origMicTrackClone = MST.prototype.clone;
      MST.prototype.clone = function clone(...args) {
        const copy = origMicTrackClone.apply(this, args);
        if (isMicTrack(this)) rememberMic(copy);
        if (isShareAudio(this)) rememberShareAudio(copy);
        return copy;
      };
    }
    setInterval(micPoll, MIC_POLL_MS);
  }

  // ---------------------------------------------------------------------------
  // Messages from the content script: top frame window; in a nested frame it answers into it
  // ---------------------------------------------------------------------------
  const status = () => ({ hooks: { gdm: gdmHookInPlace(), pc: pcHooked } });

  window.addEventListener('message', (e) => {
    try {
      const d = e.data;
      if (!d || d[TAG] !== 1 || d.from !== 'page' || e.source !== window.top || e.origin !== MEET_ORIGIN) return;
      if (d.type === 'main/ping') {
        post('main/ready', status());
      } else if (d.type === 'gate/ack') {
        const release = d.data && ackWaiters.get(d.data.id);
        if (release) release(d.data.closedWindow);
      }
    } catch (_) {
      /* ignore */
    }
  });

  post('main/ready', status());
})();
