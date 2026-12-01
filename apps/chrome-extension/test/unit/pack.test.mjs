import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from '../helpers/load-scripts.mjs';

const manifest = JSON.parse(readFileSync(join(ROOT, 'extension/manifest.json'), 'utf8'));

function packTo(out) {
  const printed = execFileSync('node', [join(ROOT, 'tools/pack.mjs'), '--out', out], { encoding: 'utf8' }).trim();
  const list = execFileSync('unzip', ['-Z1', printed], { encoding: 'utf8' }).split('\n').filter(Boolean);
  return { printed, list };
}

test('pack: archive name, one folder, manifest files, no service files', () => {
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

    // nothing from outside extension/ and no service files
    for (const f of files) {
      assert.ok(!/^bc-assistant\/(test|tools|\.cache|dist|node_modules)\//.test(f), `must not be packed: ${f}`);
      assert.ok(!/(^|\/)(\.DS_Store|__MACOSX|package\.json|README\.md|INSTALL\.md)($|\/)/.test(f), `service file: ${f}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('pack: a second run replaces the archive', () => {
  const out = mkdtempSync(join(tmpdir(), 'bc-pack-test-'));
  try {
    const a = packTo(out);
    const b = packTo(out);
    assert.deepEqual(b.list, a.list);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('pack: .DS_Store files are left out', async () => {
  const { pack } = await import('../../tools/pack.mjs');
  const work = mkdtempSync(join(tmpdir(), 'bc-pack-test-'));
  try {
    const src = join(work, 'ext');
    mkdirSync(join(src, 'sub'), { recursive: true });
    writeFileSync(join(src, 'manifest.json'), JSON.stringify({ version: '9.9.9' }));
    writeFileSync(join(src, '.DS_Store'), 'x');
    writeFileSync(join(src, 'sub', '.DS_Store'), 'x');
    writeFileSync(join(src, 'sub', 'a.js'), '//');
    const zip = pack({ out: join(work, 'out'), src });
    assert.equal(zip, join(work, 'out', 'bc-assistant-9.9.9.zip'));
    const list = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).split('\n').filter(Boolean);
    assert.ok(list.includes('bc-assistant/sub/a.js'));
    assert.deepEqual(list.filter((f) => f.includes('DS_Store') || f.includes('__MACOSX')), []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
