// Builds the archive for managers: dist/bc-assistant-<version>.zip with one folder bc-assistant/
// that holds the contents of extension/. Mac only (uses ditto). Usage: node tools/pack.mjs [--out <dir>]
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const DEFAULT_OUT = path.resolve(ROOT, '../../dist');
const FOLDER = 'bc-assistant';

// Service files and folders: .DS_Store, ._* (AppleDouble), editor swap files, .claude/ and the like.
// The plugin has no files of its own whose names start with a dot.
const isServiceFile = (name) => name.startsWith('.') || name === 'Icon\r';

// Returns the path of the archive. `out` is the folder to put it in, `src` the plugin folder (tests pass their own).
export function pack({ out = DEFAULT_OUT, src = EXT } = {}) {
  if (process.platform !== 'darwin') throw new Error('pack works on Mac only: it needs ditto');
  const { version } = JSON.parse(readFileSync(path.join(src, 'manifest.json'), 'utf8'));
  if (!version) throw new Error('manifest.json has no version');
  const zip = path.join(out, `${FOLDER}-${version}.zip`);

  // Stage a clean copy without service files: ditto would pack them as they are.
  const stage = mkdtempSync(path.join(tmpdir(), 'bc-pack-'));
  try {
    cpSync(src, path.join(stage, FOLDER), {
      recursive: true,
      filter: (file) => file === src || !isServiceFile(path.basename(file)),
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

// Run as a script. realpath on both sides: Node resolves symlinks for the main module, argv[1] keeps them.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const { values } = parseArgs({ options: { out: { type: 'string' } }, strict: true });
  const zip = pack(values.out === undefined ? {} : { out: path.resolve(values.out) });
  console.log(zip);
}
