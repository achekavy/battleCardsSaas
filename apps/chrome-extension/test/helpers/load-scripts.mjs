// Runs plugin scripts (plain scripts, no import/export) in the test process.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// paths are relative to apps/chrome-extension/, e.g. 'extension/shared/contracts.js'.
export function loadScripts(paths) {
  for (const p of paths) {
    const file = resolve(ROOT, p);
    vm.runInThisContext(readFileSync(file, 'utf8'), { filename: file });
  }
  return globalThis.BC;
}
