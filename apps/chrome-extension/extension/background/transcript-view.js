// Private relay for the current call's PiP iframe. Only the publisher holds history.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});
  const PUBLISHER = 'call-transcript-publisher';
  const VIEW = 'call-transcript-view';
  const MEET = 'https://meet.google.com';
  const DRAW = new Set(['transcript/reset', 'transcript/layout', 'transcript/upsert', 'transcript/remove']);
  const bindings = new Map();
  const used = new Set();
  let usedCallId;

  function matches(session, { tabId, callId, pageId }) {
    return session.state === 'on' && session.tabId === tabId && session.callId === callId && session.pageId === pageId;
  }

  function close(binding) {
    bindings.delete(binding.viewId);
    binding.publisher.disconnect();
    binding.view?.disconnect();
  }

  function sessionChanged(_state, session) {
    for (const binding of bindings.values()) {
      if (!matches(session, binding)) close(binding);
    }
    if (session.callId !== usedCallId) {
      used.clear();
      usedCallId = session.callId;
    }
  }

  function connectPublisher(port, tabId) {
    let binding;
    let registering = false;
    let disconnected = false;
    port.onDisconnect.addListener(() => {
      disconnected = true;
      if (binding && bindings.get(binding.viewId) === binding) close(binding);
    });
    port.onMessage.addListener(async (message) => {
      try {
        if (disconnected) return;
        const { type, callId, pageId, viewId } = message ?? {};
        if (type === 'transcript/register' && !registering) {
          registering = true;
          const candidate = { tabId, callId, pageId, viewId, publisher: port };
          const session = await BC.session.get();
          if (disconnected) return;
          if (!matches(session, candidate) || typeof viewId !== 'string' || !viewId) {
            disconnected = true;
            return port.disconnect();
          }
          if (session.callId !== usedCallId) sessionChanged(null, session);
          if (used.has(viewId)) {
            disconnected = true;
            return port.disconnect();
          }
          used.add(viewId);
          binding = candidate;
          bindings.set(viewId, binding);
          port.postMessage({ type: 'transcript/registered', viewId });
        } else if (DRAW.has(type) && binding?.view) {
          const session = await BC.session.get();
          if (disconnected || bindings.get(binding.viewId) !== binding) return;
          if (!matches(session, binding)) return close(binding);
          binding.view.postMessage(message);
        }
      } catch {
        disconnected = true;
        if (binding && bindings.get(binding.viewId) === binding) close(binding);
        else port.disconnect();
      }
    });
  }

  function connectView(port) {
    let binding;
    let attempted = false;
    let disconnected = false;
    port.onDisconnect.addListener(() => {
      disconnected = true;
      if (binding && bindings.get(binding.viewId) === binding) close(binding);
    });
    port.onMessage.addListener(async (message) => {
      if (attempted || disconnected) return;
      attempted = true;
      const candidate = message?.type === 'transcript/bind' && bindings.get(message.viewId);
      if (!candidate || candidate.view) return port.disconnect();
      try {
        const session = await BC.session.get();
        if (disconnected) return;
        if (bindings.get(candidate.viewId) !== candidate || candidate.view || !matches(session, candidate)) {
          return port.disconnect();
        }
        binding = candidate;
        binding.view = port;
        binding.publisher.postMessage({ type: 'transcript/ready', viewId: binding.viewId });
      } catch {
        if (binding && bindings.get(binding.viewId) === binding) close(binding);
        else port.disconnect();
      }
    });
  }

  function onConnect(port) {
    if (port.name !== PUBLISHER && port.name !== VIEW) return false;
    const sender = port.sender;
    if (sender?.id !== chrome.runtime.id) {
      port.disconnect();
    } else if (port.name === PUBLISHER && sender.origin === MEET && sender.frameId === 0 && Number.isInteger(sender.tab?.id)) {
      connectPublisher(port, sender.tab.id);
    } else if (port.name === VIEW && sender.url === chrome.runtime.getURL('pages/call-transcript.html')) {
      connectView(port);
    } else {
      port.disconnect();
    }
    return true;
  }

  BC.transcriptView = { onConnect, sessionChanged };
})();
