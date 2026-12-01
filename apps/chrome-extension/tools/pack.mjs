// Builds the archive for managers: dist/bc-assistant-<version>.zip with one folder bc-assistant/
// that holds the contents of extension/. Mac only (uses ditto). Usage: node tools/pack.mjs [--out <dir>]
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const DEFAULT_OUT = path.resolve(ROOT, '../../dist');
const FOLDER = 'bc-assistant';

// Returns the path of the archive. `out` is the folder to put it in, `src` the plugin folder (tests pass their own).
export function pack({ out = DEFAULT_OUT, src = EXT } = {}) {
  const { version } = JSON.parse(readFileSync(path.join(src, 'manifest.json'), 'utf8'));
  if (!version) throw new Error('manifest.json has no version');
  const zip = path.join(out, `${FOLDER}-${version}.zip`);

  // Stage a clean copy: no service files (.DS_Store) in the archive.
  const stage = mkdtempSync(path.join(tmpdir(), 'bc-pack-'));
  try {
    cpSync(src, path.join(stage, FOLDER), {
      recursive: true,
      filter: (file) => path.basename(file) !== '.DS_Store',
    });
    mkdirSync(out, { recursive: true });
    rmSync(zip, { force: true });
    // --norsrc/--noextattr/--noqtn: no __MACOSX entries and no extended attributes.
    execFileSync('ditto', ['-c', '-k', '--keepParent', '--norsrc', '--noextattr', '--noqtn', path.join(stage, FOLDER), zip]);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return zip;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--out');
  if (i !== -1 && !process.argv[i + 1]) {
    console.error('--out needs a folder');
    process.exit(1);
  }
  const zip = pack(i === -1 ? {} : { out: path.resolve(process.argv[i + 1]) });
  console.log(zip);
}
