import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from '../helpers/load-scripts.mjs';

// The archive is built with ditto, which exists only on a Mac.
const skip = process.platform !== 'darwin' && 'pack needs ditto (Mac only)';

const manifest = JSON.parse(readFileSync(join(ROOT, 'extension/manifest.json'), 'utf8'));

const listZip = (zip) => execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).split('\n').filter(Boolean);

function packTo(out) {
  const printed = execFileSync(process.execPath, [join(ROOT, 'tools/pack.mjs'), '--out', out], { encoding: 'utf8' }).trim();
  return { printed, list: listZip(printed) };
}

// Small plugin folder for the tests of pack() itself.
function makeSrc(dir, files) {
  for (const [name, text] of Object.entries({ 'manifest.json': JSON.stringify({ version: '9.9.9' }), ...files })) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

test('pack: archive name, one folder, manifest files, no service files', { skip }, () => {
  const out = mkdtempSync(join(tmpdir(), 'bc-pack-test-'));
  try {
    const { printed, list } = packTo(out);
    assert.equal(printed, join(out, `bc-assistant-${manifest.version}.zip`));

    // everything is inside the single folder bc-assistant/
    for (const f of list) assert.ok(f.startsWith('bc-assistant/'), `outside the folder: ${f}`);
    const files = new Set(list.filter((f) => !f.endsWith('/')));
    assert.ok(files.has('bc-assistant/manifest.json'));

    // every file named in the manifest is in the archive
    const named = [
      manifest.background.service_worker,
      manifest.action.default_popup,
      manifest.options_page,
      ...manifest.content_scripts.flatMap((cs) => cs.js),
      ...Object.values(manifest.icons),
      ...Object.values(manifest.action.default_icon),
    ];
    for (const f of named) assert.ok(files.has(`bc-assistant/${f}`), `missing in archive: ${f}`);
    assert.ok(files.has('bc-assistant/data/cardset.json'));
    assert.ok(files.has('bc-assistant/pages/welcome.html'));

    // nothing from outside extension/ and no service files or folders (entries of folders too)
    for (const f of list) {
      assert.ok(!/^bc-assistant\/(test|tools|\.cache|dist|node_modules)\//.test(f), `must not be packed: ${f}`);
      assert.ok(!/(^|\/)(\.[^/]*|__MACOSX|package\.json|README\.md|INSTALL\.md)($|\/)/.test(f), `service file: ${f}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('pack: --out=<dir> form works too', { skip }, () => {
  const out = mkdtempSync(join(tmpdir(), 'bc-pack-test-'));
  try {
    const printed = execFileSync(process.execPath, [join(ROOT, 'tools/pack.mjs'), `--out=${out}`], { encoding: 'utf8' }).trim();
    assert.equal(printed, join(out, `bc-assistant-${manifest.version}.zip`));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('pack: a second run replaces the archive, nothing from the old one is left', { skip }, async () => {
  const { pack } = await import('../../tools/pack.mjs');
  const work = mkdtempSync(join(tmpdir(), 'bc-pack-test-'));
  try {
    const out = join(work, 'out');
    const first = pack({ out, src: makeSrc(join(work, 'a'), { 'old.js': '//' }) });
    assert.ok(listZip(first).includes('bc-assistant/old.js'));
    const second = pack({ out, src: makeSrc(join(work, 'b'), { 'new.js': '//' }) });
    assert.equal(second, first);
    const list = listZip(second);
    assert.ok(list.includes('bc-assistant/new.js'));
    assert.ok(!list.includes('bc-assistant/old.js'), 'old archive content survived');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('pack: service files and folders are left out', { skip }, async () => {
  const { pack } = await import('../../tools/pack.mjs');
  const work = mkdtempSync(join(tmpdir(), 'bc-pack-test-'));
  try {
    const src = makeSrc(join(work, 'ext'), {
      '.DS_Store': 'x',
      'sub/.DS_Store': 'x',
      'sub/._a.js': 'x',
      'sub/.a.js.swp': 'x',
      '.claude/.cc-writes/x': 'x',
      'sub/Icon\r': 'x',
      'sub/a.js': '//',
    });
    const zip = pack({ out: join(work, 'out'), src });
    assert.equal(zip, join(work, 'out', 'bc-assistant-9.9.9.zip'));
    assert.deepEqual(listZip(zip).sort(), [
      'bc-assistant/',
      'bc-assistant/manifest.json',
      'bc-assistant/sub/',
      'bc-assistant/sub/a.js',
    ]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
