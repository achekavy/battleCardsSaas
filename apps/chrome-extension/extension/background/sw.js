// Service worker entry: loads the background modules and starts the router.
importScripts('/shared/contracts.js', '/shared/call-format.js', '/background/cardset.js', '/background/session.js', '/background/diag-log.js', '/background/test-menu.js', '/background/transcript.js', '/background/usage.js', '/background/audio-control.js', '/background/call-store.js', '/background/recognizer.js', '/background/trigger.js', '/background/router.js');
BC.router.start();
