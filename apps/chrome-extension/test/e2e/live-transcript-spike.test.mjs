import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sleep, startBrowser } from './harness.mjs';

const MEET_URL = 'https://meet.google.com/abc-defg-hij';
const FIXTURE = fileURLToPath(new URL('./fixtures/live-transcript-spike/', import.meta.url));
const SYNTHETIC_TEXT = 'Synthetic transcript: the violet teapot quotes a new price.';

async function waitFor(read, description) {
  const deadline = Date.now() + 8000;
  do {
    const result = await read();
    if (result) return result;
    await sleep(50);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

async function click(browser, sessionId, selector) {
  const { x, y, hit } = await browser.evalIn(sessionId, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    const rect = element.getBoundingClientRect();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    return { x, y, hit: document.elementFromPoint(x, y) === element };
  })()`);
  assert.ok(hit, `${selector} must be visible and clickable`);
  await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId);
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId);
}

test('real Meet: PiP resize, placement and extension frame isolation', { timeout: 60000 }, async (t) => {
  const browser = await startBrowser({ extensionPath: FIXTURE, headless: false, offline: false });
  t.after(() => browser.close());
  const { send, evalIn } = browser;
  t.diagnostic((await send('Browser.getVersion')).product);
  const attach = async (targetId) =>
    (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const meet = await attach(targetId);
  const meetEval = (expression) => evalIn(meet, expression);
  const inPip = (body) => meetEval(`(() => {
    const pip = documentPictureInPicture.window;
    if (!pip) return null;
    const doc = pip.document;
    ${body}
  })()`);

  await send('Page.enable', {}, meet);
  await send('Network.enable', {}, meet);
  const response = waitForMeetResponse(browser, meet);
  await send('Page.navigate', { url: MEET_URL }, meet);
  t.diagnostic(`Meet CSP directives: ${JSON.stringify(await response)}`);
  await waitFor(() => meetEval("Boolean(document.querySelector('#transcript-spike-open'))"), 'the fixture on Meet');
  assert.equal(await meetEval('location.href'), MEET_URL);
  await meetEval(`(() => {
    const messages = [];
    const collect = (event) => {
      if (typeof event.data?.type === 'string' && event.data.type.startsWith('transcript/')) {
        messages.push(JSON.stringify(event.data));
      }
    };
    window.addEventListener('message', collect);
    documentPictureInPicture.addEventListener('enter', (event) => event.window.addEventListener('message', collect));
    window.transcriptSpikeMessages = messages;
  })()`);

  async function open({ initialPlacement, acceptOpener = false }) {
    await send('Page.bringToFront', {}, meet);
    await meetEval(`Object.assign(document.querySelector('#transcript-spike-open').dataset, ${JSON.stringify({
      initialPlacement: String(initialPlacement), acceptOpener: String(acceptOpener),
    })})`);
    await click(browser, meet, '#transcript-spike-open');
    await waitFor(async () => {
      const error = await meetEval("document.querySelector('#transcript-spike-open').dataset.error");
      assert.equal(error, undefined, 'requestWindow failed');
      return inPip("return doc.querySelector('#transcript-spike-frame') !== null;");
    }, 'the PiP shell');
    const target = await waitFor(async () => {
      const { targetInfos } = await send('Target.getTargets');
      return targetInfos.find((info) => info.title === 'Transcript spike PiP');
    }, 'the PiP target for trusted input');
    return attach(target.targetId);
  }

  const dimensions = () => inPip(`return {
    width: pip.innerWidth, height: pip.innerHeight,
    outerWidth: pip.outerWidth, outerHeight: pip.outerHeight,
    screenWidth: pip.screen.availWidth, screenHeight: pip.screen.availHeight,
  };`);

  async function resize(pip, previous, direction) {
    await click(browser, pip, '#transcript-spike-resize');
    assert.deepEqual(await inPip("return {...doc.querySelector('#transcript-spike-resize').dataset};"), {
      trusted: 'true', active: 'true',
    });
    return waitFor(async () => {
      const current = await dimensions();
      return direction * (current.width - previous.width) > 0 && current;
    }, 'the PiP viewport to resize');
  }

  async function close() {
    await inPip('pip.close();');
    await waitFor(() => meetEval('documentPictureInPicture.window === null'), 'PiP to close');
  }

  async function readFrame(pip) {
    const attached = browser.once(pip, 'Target.attachedToTarget');
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, pip);
    const { sessionId: frame, targetInfo } = await attached;
    assert.equal(targetInfo.type, 'iframe');
    assert.match(targetInfo.url, /^chrome-extension:\/\/[a-p]+\/transcript\.html(?:#accept-opener)?$/);
    return waitFor(() => evalIn(frame, `document.body?.dataset.event && (() => {
      const transcript = document.querySelector('#transcript');
      const range = document.createRange();
      range.selectNodeContents(transcript);
      const rect = range.getBoundingClientRect();
      return {
        event: JSON.parse(document.body.dataset.event),
        text: transcript.textContent,
        visible: rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.top >= 0 &&
          rect.right <= innerWidth && rect.bottom <= innerHeight &&
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === transcript,
      };
    })()`), 'delivery attempt in the extension frame');
  }

  const pip = await open({ initialPlacement: true });
  const compact = await dimensions();
  const strict = await readFrame(pip);
  t.diagnostic(`Strict parent check: ${JSON.stringify(strict.event)}`);
  assert.deepEqual(strict.event, { parent: false, opener: true, origin: 'https://meet.google.com' });
  assert.equal(strict.text, '', 'the strict design rejects the opener as sender');

  const wide = await resize(pip, compact, 1);
  const restored = await resize(pip, wide, -1);
  t.diagnostic(`PiP sizes: ${JSON.stringify({ compact, wide, restored })}`);
  assert.equal(compact.width, 400);
  assert.ok(wide.width >= compact.width + 200, 'wide PiP must make room for a second column');
  assert.equal(wide.height, compact.height);
  assert.deepEqual(restored, compact);
  await resize(pip, restored, 1);
  await close();

  // Control: ask for 400 px again but let Chrome reuse placement.
  await open({ initialPlacement: false });
  const reused = await dimensions();
  await close();

  // Try the opener as verified sender only to check confidentiality independently of the strict check.
  const newPip = await open({ initialPlacement: true, acceptOpener: true });
  const fresh = await dimensions();
  t.diagnostic(`After closing wide PiP: ${JSON.stringify({ reused, fresh })}`);
  assert.equal(reused.width, wide.width);
  assert.deepEqual(fresh, compact);

  const frame = await readFrame(newPip);
  assert.deepEqual(frame.event, strict.event);
  assert.equal(frame.text, SYNTHETIC_TEXT);
  assert.ok(frame.visible, 'the transcript is rendered inside the extension frame viewport');

  const main = await inPip(`
    const frame = doc.querySelector('#transcript-spike-frame');
    const r = frame.getBoundingClientRect();
    let readError;
    try { void frame.contentWindow.document.body.textContent; }
    catch (error) { readError = error.name; }
    return {
      button: doc.querySelector('#transcript-spike-resize').textContent,
      contentDocumentIsNull: frame.contentDocument === null,
      readError,
      visible: doc.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === frame &&
        r.left >= 0 && r.top >= 0 && r.right <= pip.innerWidth && r.bottom <= pip.innerHeight,
      shell: doc.documentElement.outerHTML,
      url: frame.src,
      messages: window.transcriptSpikeMessages,
    };
  `);
  assert.equal(main.button, 'Expand transcript');
  assert.equal(main.contentDocumentIsNull, true);
  assert.equal(main.readError, 'SecurityError');
  assert.ok(main.visible, 'the iframe is visible and fits inside the PiP viewport');
  assert.ok(main.messages.includes('{"type":"transcript/ready"}'));
  assert.ok(!JSON.stringify(main).includes(SYNTHETIC_TEXT));
  assert.ok(!(await meetEval('document.documentElement.outerHTML')).includes(SYNTHETIC_TEXT));
});

function waitForMeetResponse(browser, meet) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error('No document response from Meet'));
    }, 15000);
    const off = browser.onEvent(({ method, sessionId, params }) => {
      if (sessionId !== meet || method !== 'Network.responseReceived' ||
          params.type !== 'Document' || params.response.url !== MEET_URL) return;
      clearTimeout(timer);
      off();
      const { status, headers } = params.response;
      const policies = Object.entries(headers).filter(([name]) => /^content-security-policy(-report-only)?$/i.test(name));
      if (status !== 200 || !policies.some(([name]) => name.toLowerCase() === 'content-security-policy')) {
        reject(new Error(`Expected a Meet document with an enforcing CSP, got HTTP ${status}`));
        return;
      }
      resolve(policies.map(([name, policy]) => [name, policy.split(/[;\n]/).map((directive) => directive.trim().split(/\s/)[0])]));
    });
  });
}
