// In-memory stand-in for the chrome.* APIs the service worker uses. Every call is recorded in `calls`.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadScripts, ROOT } from './load-scripts.mjs';

export const EXT_ID = 'testextid';
export const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
// dispatch() resolves to this when no listener answered.
export const NO_RESPONSE = Symbol('no response');

function makeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    hasListener: (fn) => listeners.includes(fn),
    fire: (...args) => listeners.map((fn) => fn(...args)),
  };
}

// opts.storage: { local, session } maps from an earlier fake, to simulate a service worker restart.
export function createFakeChrome(opts = {}) {
  const calls = [];
  const record = (api, ...args) => calls.push({ api, args: structuredClone(args) });
  const onStorageChanged = makeEvent();
  const stores = opts.storage || { local: new Map(), session: new Map() };

  function makeArea(name) {
    const data = stores[name];
    const onChanged = makeEvent();
    const notify = (changes) => {
      if (!Object.keys(changes).length) return;
      onChanged.fire(changes);
      onStorageChanged.fire(changes, name);
    };
    return {
      onChanged,
      async get(keys) {
        record(`storage.${name}.get`, keys);
        const out = {};
        let list;
        if (keys == null) list = [...data.keys()];
        else if (typeof keys === 'string') list = [keys];
        else if (Array.isArray(keys)) list = keys;
        else {
          for (const [k, def] of Object.entries(keys)) out[k] = data.has(k) ? structuredClone(data.get(k)) : def;
          return out;
        }
        for (const k of list) if (data.has(k)) out[k] = structuredClone(data.get(k));
        return out;
      },
      async set(items) {
        record(`storage.${name}.set`, items);
        const changes = {};
        for (const [k, v] of Object.entries(items)) {
          changes[k] = { oldValue: data.get(k), newValue: structuredClone(v) };
          data.set(k, structuredClone(v));
        }
        notify(changes);
      },
      async remove(keys) {
        record(`storage.${name}.remove`, keys);
        const changes = {};
        for (const k of [].concat(keys)) {
          if (data.has(k)) changes[k] = { oldValue: data.get(k) };
          data.delete(k);
        }
        notify(changes);
      },
      async clear() {
        record(`storage.${name}.clear`);
        const changes = {};
        for (const [k, v] of data) changes[k] = { oldValue: v };
        data.clear();
        notify(changes);
      },
    };
  }

  const onMessage = makeEvent();
  const onConnect = makeEvent();
  // The hidden page, as Chrome keeps it: one at a time. opts.offscreenOpen: a page left open before the start.
  const offscreen = { open: !!opts.offscreenOpen };
  const offscreenUrl = `${EXT_ORIGIN}/offscreen/offscreen.html`;
  const scheduled = new Map(); // chrome.alarms: name -> info
  const closedTabs = new Set(); // tab ids for which tabs.get fails, as for a closed tab
  const onAlarm = makeEvent();

  const chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p) => `${EXT_ORIGIN}/${String(p).replace(/^\//, '')}`,
      onMessage,
      onConnect,
      onInstalled: makeEvent(),
      // Tests replace this to answer the hidden page's messages (audio/start, audio/stop, ...).
      offscreenReply: async () => ({ ok: true, usage: [] }),
      // As in Chrome: no hidden page means no receiver.
      async sendMessage(message) {
        record('runtime.sendMessage', message);
        if (!offscreen.open) throw new Error('Could not establish connection. Receiving end does not exist.');
        return chrome.runtime.offscreenReply(message);
      },
      async getContexts(filter = {}) {
        record('runtime.getContexts', filter);
        const urlOk = !filter.documentUrls || filter.documentUrls.includes(offscreenUrl);
        return offscreen.open && urlOk ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [];
      },
    },
    offscreen: {
      async createDocument(options) {
        record('offscreen.createDocument', options);
        if (offscreen.open) throw new Error('Only a single offscreen document may be created.');
        offscreen.open = true;
      },
      async closeDocument() {
        record('offscreen.closeDocument');
        if (!offscreen.open) throw new Error('No offscreen document to close.');
        offscreen.open = false;
      },
    },
    alarms: {
      onAlarm,
      async create(name, info) {
        record('alarms.create', name, info);
        scheduled.set(name, info);
      },
      async clear(name) {
        record('alarms.clear', name);
        return scheduled.delete(name);
      },
    },
    storage: { local: makeArea('local'), session: makeArea('session'), onChanged: onStorageChanged },
    tabs: {
      onRemoved: makeEvent(),
      onUpdated: makeEvent(),
      // Tests replace this to simulate a tab's answer or a missing receiver (throw).
      reply: async () => ({ ok: true }),
      async sendMessage(tabId, message, options) {
        record('tabs.sendMessage', tabId, message, options);
        return chrome.tabs.reply(tabId, message, options);
      },
      async create(props) {
        record('tabs.create', props);
        return { id: 999, ...props };
      },
      async get(tabId) {
        record('tabs.get', tabId);
        if (closedTabs.has(tabId)) throw new Error(`No tab with id: ${tabId}.`);
        return { id: tabId };
      },
    },
    action: {
      async setIcon(details) {
        record('action.setIcon', details);
      },
      async setTitle(details) {
        record('action.setTitle', details);
      },
    },
  };

  return {
    chrome,
    calls,
    stores,
    offscreenState: offscreen,
    scheduledAlarms: scheduled,
    closedTabs,
    // Calls only, by api name.
    callsTo: (api) => calls.filter((c) => c.api === api).map((c) => c.args),
    // Delivers a message like runtime.onMessage does; resolves to the answer or NO_RESPONSE.
    dispatch(message, sender) {
      return new Promise((done) => {
        let answered = false;
        const sendResponse = (r) => {
          if (answered) return;
          answered = true;
          done(structuredClone(r));
        };
        const keepOpen = onMessage.fire(structuredClone(message), sender, sendResponse).some((r) => r === true);
        if (!keepOpen && !answered) done(NO_RESPONSE);
      });
    },
    // Opens a port from `sender` as runtime.connect does; returns the port the service worker gets.
    connect(name, sender) {
      const port = {
        name,
        sender,
        disconnected: false,
        posted: [],
        onMessage: makeEvent(),
        onDisconnect: makeEvent(),
        postMessage(message) {
          if (port.disconnected) throw new Error('Attempting to use a disconnected port object');
          port.posted.push(structuredClone(message));
        },
        // As in Chrome: the other end gets onDisconnect, this side only stops using the port.
        disconnect() {
          port.disconnected = true;
        },
      };
      onConnect.fire(port);
      return port;
    },
    // The page closed its end: the service worker's onDisconnect fires.
    closePage(port) {
      port.disconnected = true;
      port.onDisconnect.fire();
    },
  };
}

// Sets globalThis.chrome and a fetch that serves extension files from disk.
export function installFakeChrome(opts) {
  const fake = createFakeChrome(opts);
  globalThis.chrome = fake.chrome;
  globalThis.fetch = async (url) => {
    const prefix = `${EXT_ORIGIN}/`;
    if (!String(url).startsWith(prefix)) throw new Error(`fake fetch: unexpected url ${url}`);
    const text = await readFile(resolve(ROOT, 'extension', String(url).slice(prefix.length)), 'utf8');
    return { ok: true, status: 200, json: async () => JSON.parse(text) };
  };
  return fake;
}

// Senders as Chrome reports them.
export const meetSender = (tabId, path = '/abc-defg-hij') => ({
  id: EXT_ID,
  url: `https://meet.google.com${path}`,
  origin: 'https://meet.google.com',
  frameId: 0,
  tab: { id: tabId, url: `https://meet.google.com${path}` },
});
export const extPageSender = (page) => ({ id: EXT_ID, url: `${EXT_ORIGIN}/pages/${page}.html`, origin: EXT_ORIGIN });
// The hidden page: an extension page without a tab.
export const offscreenSender = { id: EXT_ID, url: `${EXT_ORIGIN}/offscreen/offscreen.html`, origin: EXT_ORIGIN };

const SW_FILES = [
  'extension/shared/contracts.js',
  'extension/background/cardset.js',
  'extension/background/session.js',
  'extension/background/diag-log.js',
  'extension/background/test-menu.js',
  'extension/background/transcript.js',
  'extension/background/transcript-view.js',
  'extension/background/usage.js',
  'extension/background/audio-control.js',
  'extension/background/recognizer.js',
  'extension/background/trigger.js',
  'extension/background/router.js',
];

// Loads the service worker files fresh, like sw.js does, and starts the router.
// Pass `fake.stores` of an earlier run to simulate a service worker restart with the same storage.
// `beforeStart(fake)` runs before the router starts, e.g. to make a chrome.* call fail.
export function startServiceWorker({ storage, beforeStart, offscreenOpen } = {}) {
  delete globalThis.BC;
  const fake = installFakeChrome({ storage, offscreenOpen });
  const BC = loadScripts(SW_FILES);
  beforeStart?.(fake);
  BC.router.start();
  return { BC, fake };
}

// Lets queued promise callbacks run (fake chrome answers via promises only).
export const settle = () => new Promise((r) => setImmediate(r));
