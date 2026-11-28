// BC spike 0001 — hooks that run inside Google Meet's own JavaScript world (MAIN world),
// at document_start, in every frame of meet.google.com.
//
// What it does (experiment only, not product code):
// - wraps getDisplayMedia() to learn when a screen share starts, what is shared
//   (tab / window / entire screen) and when it ends; can briefly hold the stream
//   until content.js confirms the hint window is closed ("gate");
// - controls Meet's automatic picture-in-picture handler (leave / block / replace with ours);
// - logs Meet's own picture-in-picture calls;
// - watches RTCPeerConnection state to tell "in a call" from the pre-join screen.
// All findings are posted to content.js (isolated world) via window.postMessage.
(() => {
  'use strict';

  const FLAG = '__bcSpike0001Main';
  if (window[FLAG]) return;
  try {
    Object.defineProperty(window, FLAG, { value: true });
  } catch (_) {
    /* ignore */
  }

  const TAG = '__bcSpike0001';
  const MEET_ORIGIN = 'https://meet.google.com';
  const IS_TOP = window === window.top;
  const INSTANCE = Math.random().toString(36).slice(2, 8);
  const ACK_TIMEOUT_MS = 500;
  let seq = 0;

  // Defaults until content.js sends the real settings.
  const settings = {
    meetAutoPip: 'leave', // 'leave' | 'block' | 'ours'
    gateMs: 250,
    pipWidth: 360,
    pipHeight: 260,
    preferInitialPlacement: false,
  };

  const hasActivation = () => !!(navigator.userActivation && navigator.userActivation.isActive);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function post(type, data) {
    const msg = {
      [TAG]: 1,
      from: 'main',
      inst: INSTANCE,
      frame: IS_TOP ? 'top' : 'sub',
      type,
      data: data || {},
      t: Date.now(),
    };
    try {
      if (IS_TOP) window.postMessage(msg, location.origin);
      else window.top.postMessage(msg, MEET_ORIGIN);
    } catch (_) {
      /* ignore */
    }
  }

  // Makes option objects safe to post (drops functions and platform objects).
  function safe(value, depth = 0) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'function') return '[function]';
    if (typeof value !== 'object') return value;
    if (depth > 3) return '[...]';
    if (Array.isArray(value)) return value.slice(0, 10).map((v) => safe(v, depth + 1));
    const out = {};
    const ctor = value.constructor && value.constructor.name;
    if (ctor && ctor !== 'Object') out.__type = ctor;
    for (const key of Object.keys(value).slice(0, 30)) {
      try {
        out[key] = safe(value[key], depth + 1);
      } catch (_) {
        out[key] = '[error]';
      }
    }
    return out;
  }

  function bounds(w) {
    try {
      return { x: w.screenX, y: w.screenY, w: w.outerWidth, h: w.outerHeight, iw: w.innerWidth, ih: w.innerHeight };
    } catch (_) {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Screen sharing: getDisplayMedia + tracking of the resulting video tracks
  // ---------------------------------------------------------------------------
  const MD = window.MediaDevices;
  const origGetDisplayMedia = MD && MD.prototype && MD.prototype.getDisplayMedia;
  const displayTracks = new Map(); // MediaStreamTrack -> { key, surface, via }
  let trackKeySeq = 0;
  let pendingGdm = 0;
  let pollTimer = null;
  const ackWaiters = new Map();

  function shareSnapshot() {
    const tracks = [];
    for (const [track, info] of displayTracks) {
      tracks.push({ key: info.key, surface: info.surface, state: track.readyState, via: info.via });
    }
    return { pending: pendingGdm, tracks };
  }

  function reportShare(reason) {
    post('share-state', Object.assign({ reason }, shareSnapshot()));
  }

  function isUnsafeShareActive() {
    if (pendingGdm > 0) return true;
    for (const [track, info] of displayTracks) {
      if (track.readyState === 'live' && info.surface !== 'browser') return true;
    }
    return false;
  }

  function addDisplayTrack(track, surface, via) {
    if (!track || track.kind !== 'video' || displayTracks.has(track)) return;
    const info = { key: ++trackKeySeq, surface, via };
    displayTracks.set(track, info);
    track.addEventListener('ended', () => {
      post('track-ended-event', { key: info.key });
      checkTracks('ended-event');
    });
    if (!pollTimer) pollTimer = setInterval(() => checkTracks('poll'), 250);
  }

  // track.stop() does not fire "ended", so we also poll readyState.
  function checkTracks(reason) {
    let changed = false;
    for (const [track, info] of displayTracks) {
      if (track.readyState !== 'live') {
        displayTracks.delete(track);
        changed = true;
        continue;
      }
      let surface = info.surface;
      try {
        surface = track.getSettings().displaySurface || surface;
      } catch (_) {
        /* ignore */
      }
      if (surface !== info.surface) {
        post('surface-changed', { key: info.key, from: info.surface, to: surface });
        info.surface = surface;
        changed = true;
      }
    }
    if (changed) reportShare(reason);
    if (displayTracks.size === 0 && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function waitAck(id, timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        ackWaiters.delete(id);
        resolve(false);
      }, timeoutMs);
      ackWaiters.set(id, () => {
        clearTimeout(timer);
        ackWaiters.delete(id);
        resolve(true);
      });
    });
  }

  let wrappedGetDisplayMedia = null;
  if (origGetDisplayMedia) {
    wrappedGetDisplayMedia = function getDisplayMedia(constraints) {
      const id = `${INSTANCE}-${++seq}`;
      pendingGdm++;
      post('gdm-call', Object.assign({ id, constraints: safe(constraints), activation: hasActivation() }, shareSnapshot()));
      let promise;
      try {
        promise = origGetDisplayMedia.call(this, constraints);
      } catch (e) {
        pendingGdm--;
        post('gdm-rejected', Object.assign({ id, name: e && e.name, msg: e && e.message, sync: true }, shareSnapshot()));
        throw e;
      }
      return promise.then(
        async (stream) => {
          const videoTracks = stream.getVideoTracks();
          let surface = 'unknown';
          let label = '';
          let width;
          let height;
          if (videoTracks[0]) {
            try {
              const s = videoTracks[0].getSettings();
              surface = s.displaySurface || 'unknown';
              width = s.width;
              height = s.height;
            } catch (_) {
              /* ignore */
            }
            label = videoTracks[0].label;
          }
          videoTracks.forEach((t) => addDisplayTrack(t, surface, 'gdm'));
          pendingGdm--;
          post(
            'gdm-resolved',
            Object.assign({ id, surface, label, width, height, audio: stream.getAudioTracks().length }, shareSnapshot())
          );
          // Gate: for window / entire screen, hold the stream until content.js says
          // the hint window is closed, plus a short pause, so the first frames Meet
          // sends cannot contain our window.
          if (surface !== 'browser' && IS_TOP) {
            const t0 = Date.now();
            const acked = await waitAck(id, ACK_TIMEOUT_MS);
            const gate = Math.max(0, Math.min(700, Number(settings.gateMs) || 0));
            if (gate) await sleep(gate);
            post('gdm-released', { id, acked, gateMs: gate, heldMs: Date.now() - t0 });
          } else {
            post('gdm-released', { id, acked: null, gateMs: 0, heldMs: 0 });
          }
          return stream;
        },
        (err) => {
          pendingGdm--;
          post('gdm-rejected', Object.assign({ id, name: err && err.name, msg: err && err.message }, shareSnapshot()));
          throw err;
        }
      );
    };
    MD.prototype.getDisplayMedia = wrappedGetDisplayMedia;
  }

  // Clones of a display track keep showing the screen, so they are tracked too.
  const MST = window.MediaStreamTrack;
  if (MST && MST.prototype) {
    const origTrackClone = MST.prototype.clone;
    MST.prototype.clone = function clone() {
      const copy = origTrackClone.call(this);
      const info = displayTracks.get(this);
      if (info) addDisplayTrack(copy, info.surface, 'clone');
      return copy;
    };
    const origTrackStop = MST.prototype.stop;
    MST.prototype.stop = function stop() {
      const result = origTrackStop.call(this);
      const info = displayTracks.get(this);
      if (info) {
        post('track-stop-called', { key: info.key });
        queueMicrotask(() => checkTracks('stop'));
      }
      return result;
    };
  }
  const MS_ = window.MediaStream;
  if (MS_ && MS_.prototype) {
    const origStreamClone = MS_.prototype.clone;
    MS_.prototype.clone = function clone() {
      const copy = origStreamClone.call(this);
      try {
        const a = this.getVideoTracks();
        const b = copy.getVideoTracks();
        for (let i = 0; i < Math.min(a.length, b.length); i++) {
          const info = displayTracks.get(a[i]);
          if (info) addDisplayTrack(b[i], info.surface, 'stream-clone');
        }
      } catch (_) {
        /* ignore */
      }
      return copy;
    };
  }

  // The gate above delays the stream; if Meet calls CaptureController.setFocusBehavior()
  // too late because of it, swallow the error so Meet's share flow keeps working.
  const CC = window.CaptureController;
  if (CC && CC.prototype && CC.prototype.setFocusBehavior) {
    const origSetFocusBehavior = CC.prototype.setFocusBehavior;
    CC.prototype.setFocusBehavior = function setFocusBehavior(behavior) {
      try {
        const r = origSetFocusBehavior.call(this, behavior);
        post('focus-behavior', { behavior });
        return r;
      } catch (e) {
        post('focus-behavior-error', { behavior, name: e && e.name, msg: e && e.message });
        return undefined;
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Document picture-in-picture: our window (variant C / fallback) and Meet's calls
  // ---------------------------------------------------------------------------
  const DPP = window.DocumentPictureInPicture;
  const dpp = window.documentPictureInPicture;
  const origRequestWindow = DPP && DPP.prototype && DPP.prototype.requestWindow;

  function isOurs(w) {
    try {
      return !!(w && w.document && w.document.documentElement.hasAttribute('data-bc-spike'));
    } catch (_) {
      return false;
    }
  }

  // Opens OUR hint window from the MAIN world. Used by variant C (auto picture-in-picture
  // when the manager leaves the Meet tab) and as a fallback if the isolated world cannot.
  function openOurs(source) {
    if (!origRequestWindow || !dpp) {
      post('ours-open-failed', { source, msg: 'documentPictureInPicture is not available' });
      return;
    }
    if (isOurs(dpp.window)) {
      post('ours-open-skip', { source, reason: 'already-open' });
      return;
    }
    if (isUnsafeShareActive()) {
      post('ours-open-skip', { source, reason: 'window or screen share in progress' });
      return;
    }
    const root = document.documentElement;
    root.setAttribute('data-bc-spike-opening', source);
    const options = {
      width: settings.pipWidth,
      height: settings.pipHeight,
      preferInitialWindowPlacement: !!settings.preferInitialPlacement,
      disallowReturnToOpener: true,
    };
    const activation = hasActivation();
    let promise;
    try {
      promise = origRequestWindow.call(dpp, options);
    } catch (e) {
      root.removeAttribute('data-bc-spike-opening');
      post('ours-open-failed', { source, name: e && e.name, msg: e && e.message, activation, sync: true });
      return;
    }
    post('ours-open-requested', { source, activation });
    promise.then(
      (w) => {
        try {
          w.document.documentElement.setAttribute('data-bc-spike', source);
        } catch (_) {
          /* ignore */
        }
        root.removeAttribute('data-bc-spike-opening');
        post('ours-opened', { source, bounds: bounds(w) });
      },
      (e) => {
        root.removeAttribute('data-bc-spike-opening');
        post('ours-open-failed', { source, name: e && e.name, msg: e && e.message, activation });
      }
    );
  }

  if (origRequestWindow) {
    DPP.prototype.requestWindow = function requestWindow(options) {
      const id = ++seq;
      let oursOpen = false;
      try {
        oursOpen = isOurs(dpp && dpp.window);
      } catch (_) {
        /* ignore */
      }
      post('meet-pip-request', {
        id,
        options: safe(options),
        activation: hasActivation(),
        visibility: document.visibilityState,
        oursOpen,
      });
      let promise;
      try {
        promise = origRequestWindow.call(this, options);
      } catch (e) {
        post('meet-pip-failed', { id, name: e && e.name, msg: e && e.message, sync: true });
        throw e;
      }
      promise.then(
        (w) => post('meet-pip-opened', { id, bounds: bounds(w) }),
        (e) => post('meet-pip-failed', { id, name: e && e.name, msg: e && e.message })
      );
      return promise;
    };
  }

  if (dpp && typeof dpp.addEventListener === 'function') {
    const origAdd = dpp.addEventListener;
    try {
      dpp.addEventListener = function addEventListener(type, listener, options) {
        if (type === 'enter') post('meet-listens-pip-enter', {});
        return origAdd.call(this, type, listener, options);
      };
    } catch (_) {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------------------
  // Meet's automatic picture-in-picture: media session action "enterpictureinpicture"
  // ---------------------------------------------------------------------------
  const MSession = window.MediaSession;
  const mediaSession = navigator.mediaSession;
  const origSetActionHandler = MSession && MSession.prototype && MSession.prototype.setActionHandler;
  let meetAutoPipHandler = null;
  let lastRegistration = '';

  function autoPipProxy(details) {
    const mode = settings.meetAutoPip;
    post('autopip-fired', {
      mode,
      meetHandler: !!meetAutoPipHandler,
      reason: details && details.reason,
      activation: hasActivation(),
      visibility: document.visibilityState,
    });
    if (mode === 'ours') {
      openOurs('autopip');
      return undefined;
    }
    if (mode === 'block') return undefined;
    if (meetAutoPipHandler) return meetAutoPipHandler.call(this, details);
    return undefined;
  }

  function applyAutoPipRegistration(reason) {
    if (!origSetActionHandler || !mediaSession) return;
    const mode = settings.meetAutoPip;
    let handler = null;
    if (mode === 'ours') handler = autoPipProxy;
    else if (mode === 'leave' && meetAutoPipHandler) handler = autoPipProxy;
    try {
      origSetActionHandler.call(mediaSession, 'enterpictureinpicture', handler);
      const key = `${mode}:${!!handler}:${!!meetAutoPipHandler}`;
      if (key !== lastRegistration) {
        lastRegistration = key;
        post('autopip-registration', { reason, mode, registered: !!handler, meetHandler: !!meetAutoPipHandler });
      }
    } catch (e) {
      post('autopip-registration-error', { reason, name: e && e.name, msg: e && e.message });
    }
  }

  if (origSetActionHandler && mediaSession) {
    MSession.prototype.setActionHandler = function setActionHandler(action, handler) {
      if (action === 'enterpictureinpicture' && this === mediaSession) {
        meetAutoPipHandler = typeof handler === 'function' ? handler : null;
        post('meet-autopip-handler', { registered: !!meetAutoPipHandler });
        applyAutoPipRegistration('meet-call');
        return undefined;
      }
      return origSetActionHandler.call(this, action, handler);
    };
  }

  // ---------------------------------------------------------------------------
  // Call state: RTCPeerConnection (language independent "in a call" signal)
  // ---------------------------------------------------------------------------
  let pcHooked = false;
  if (IS_TOP && window.RTCPeerConnection) {
    const OrigPC = window.RTCPeerConnection;
    const pcs = new Set();
    let lastPcKey = '';
    const reportPcs = () => {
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
      const key = `${connected}/${total}`;
      if (key !== lastPcKey) {
        lastPcKey = key;
        post('pc-state', { connected, total });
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
      setInterval(reportPcs, 2000); // pc.close() fires no events
    } catch (e) {
      post('pc-hook-error', { msg: String((e && e.message) || e) });
    }
  }

  // ---------------------------------------------------------------------------
  // Bridge with content.js (top frame only) and self-check
  // ---------------------------------------------------------------------------
  function status() {
    return {
      frame: IS_TOP ? 'top' : 'sub',
      hooks: {
        gdm: !!wrappedGetDisplayMedia && MD.prototype.getDisplayMedia === wrappedGetDisplayMedia,
        autopip: !!origSetActionHandler,
        dpp: !!origRequestWindow,
        pc: pcHooked,
      },
    };
  }

  if (IS_TOP) {
    window.addEventListener('message', (e) => {
      const d = e.data;
      if (!d || d[TAG] !== 1 || d.from !== 'iso' || e.source !== window) return;
      if (d.type === 'settings') {
        Object.assign(settings, d.data || {});
        applyAutoPipRegistration('settings');
      } else if (d.type === 'ping') {
        post('main-ready', status());
      } else if (d.type === 'hide-ack') {
        const done = ackWaiters.get(d.data && d.data.id);
        if (done) done();
      } else if (d.type === 'open-ours') {
        openOurs(`main:${(d.data && d.data.source) || 'fallback'}`);
      }
    });
  }

  if (wrappedGetDisplayMedia) {
    let lostReported = false;
    setInterval(() => {
      const ok =
        MD.prototype.getDisplayMedia === wrappedGetDisplayMedia &&
        (!navigator.mediaDevices || navigator.mediaDevices.getDisplayMedia === wrappedGetDisplayMedia);
      if (!ok && !lostReported) {
        lostReported = true;
        post('gdm-hook-lost', {});
      }
    }, 3000);
  }

  post('main-ready', status());
})();
