// Link between main-world.js and the content script (task 6).
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});
  BC.bridge = {};
})();
