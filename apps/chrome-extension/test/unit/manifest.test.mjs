import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ROOT } from '../helpers/load-scripts.mjs';

const EXT = join(ROOT, 'extension');
const manifest = JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8'));
const exists = (rel) => existsSync(join(EXT, rel));

test('every file named in the manifest exists', () => {
  const files = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_page,
    ...manifest.content_scripts.flatMap((cs) => cs.js),
  ];
  for (const f of files) assert.ok(exists(f), `missing ${f}`);
});

test('icons exist: "on" for the extension, "off" for the toolbar button', () => {
  for (const size of ['16', '32', '48', '128']) {
    assert.equal(manifest.icons[size], `icons/bc-on-${size}.png`);
    assert.equal(manifest.action.default_icon[size], `icons/bc-off-${size}.png`);
    assert.ok(exists(manifest.icons[size]), `missing ${manifest.icons[size]}`);
    assert.ok(exists(manifest.action.default_icon[size]), `missing ${manifest.action.default_icon[size]}`);
  }
});

test('every importScripts file of sw.js exists', () => {
  const src = readFileSync(join(EXT, 'background/sw.js'), 'utf8');
  const call = src.match(/importScripts\(([^)]*)\)/);
  assert.ok(call, 'importScripts call not found');
  const paths = [...call[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(paths.length > 0);
  assert.equal(paths[0], '/shared/contracts.js');
  for (const p of paths) assert.ok(exists(p.replace(/^\//, '')), `missing ${p}`);
});

test('every <script src> of the pages exists', () => {
  const pages = ['pages/popup.html', 'pages/options.html', 'pages/welcome.html', 'pages/mic.html', 'pages/live.html'];
  for (const page of pages) {
    const html = readFileSync(join(EXT, page), 'utf8');
    for (const m of html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) {
      const src = m[1];
      const target = src.startsWith('/') ? join(EXT, src) : resolve(dirname(join(EXT, page)), src);
      assert.ok(existsSync(target), `${page}: missing ${src}`);
    }
  }
});

test('offscreen.html loads its scripts in order, contracts.js first; the worklet file exists', () => {
  const html = readFileSync(join(EXT, 'offscreen/offscreen.html'), 'utf8');
  const srcs = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    srcs.map((s) => s.split('/').pop()),
    ['contracts.js', 'assemblyai.js', 'track-stream.js', 'audio.js', 'offscreen.js']
  );
  for (const src of srcs) assert.ok(existsSync(resolve(EXT, 'offscreen', src)), `missing ${src}`);
  assert.ok(exists('offscreen/pcm-worklet.js'));
});

test('main-world.js runs in the page world at document start in all frames', () => {
  const cs = manifest.content_scripts.find((c) => c.js.includes('content/main-world.js'));
  assert.ok(cs);
  assert.deepEqual(cs.js, ['content/main-world.js']);
  assert.equal(cs.world, 'MAIN');
  assert.equal(cs.run_at, 'document_start');
  assert.equal(cs.all_frames, true);
  assert.equal(cs.match_origin_as_fallback, true);
});

test('isolated content scripts: contracts.js first, controller.js last', () => {
  const cs = manifest.content_scripts.find((c) => c.world === undefined);
  assert.ok(cs);
  assert.equal(cs.js[0], 'shared/contracts.js');
  assert.equal(cs.js.at(-1), 'content/controller.js');
});

test('extension ID is pinned by the public key', () => {
  assert.equal(typeof manifest.key, 'string');
  assert.match(manifest.key, /^[A-Za-z0-9+/]+={0,2}$/);
  const id = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
  assert.equal(id, 'jidlojnmggghgddajgagpodkncpionfn');
});

test('permissions are exactly the PRD 2 set and Meet', () => {
  assert.deepEqual(manifest.permissions, ['storage', 'offscreen', 'tabCapture', 'activeTab', 'alarms', 'unlimitedStorage']);
  assert.deepEqual(manifest.host_permissions, ['https://meet.google.com/*']);
  assert.equal(manifest.optional_permissions, undefined);
  assert.equal(manifest.manifest_version, 3);
});
