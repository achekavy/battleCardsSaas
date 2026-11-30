// Draws extension/icons/bc-{on,off}-{16,32,48,128}.png in Chrome for Testing (canvas -> PNG).
// The PNGs are committed; run `npm run icons` only when the icons change.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, startBrowser } from '../test/e2e/harness.mjs';

const SIZES = [16, 32, 48, 128];
const COLORS = { on: '#1a73e8', off: '#80868b' };
const OUT = path.join(ROOT, 'extension', 'icons');

// Runs inside the browser page.
function draw(size, color) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const r = size * 0.22;
  g.beginPath();
  g.roundRect(0, 0, size, size, r);
  g.fillStyle = color;
  g.fill();
  g.fillStyle = '#fff';
  g.font = `700 ${Math.round(size * 0.54)}px Helvetica, Arial, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('BC', size / 2, size / 2 + size * 0.04);
  return c.toDataURL('image/png').split(',')[1];
}

const br = await startBrowser({ loadExtension: false });
try {
  const { targetId } = await br.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await br.send('Target.attachToTarget', { targetId, flatten: true });
  mkdirSync(OUT, { recursive: true });
  for (const [variant, color] of Object.entries(COLORS)) {
    for (const size of SIZES) {
      const b64 = await br.evalIn(sessionId, `(${draw.toString()})(${size}, ${JSON.stringify(color)})`);
      const file = path.join(OUT, `bc-${variant}-${size}.png`);
      writeFileSync(file, Buffer.from(b64, 'base64'));
      console.log(`wrote ${path.relative(ROOT, file)}`);
    }
  }
} finally {
  await br.close();
}
