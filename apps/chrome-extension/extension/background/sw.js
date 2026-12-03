// Service worker entry: loads the background modules and starts the router.
importScripts('/shared/contracts.js', '/background/cardset.js', '/background/session.js', '/background/diag-log.js', '/background/test-menu.js', '/background/transcript.js', '/background/usage.js', '/background/audio-control.js', '/background/router.js');
BC.router.start();
