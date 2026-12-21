const frameUrl = chrome.runtime.getURL('transcript.html');
const frameOrigin = new URL(frameUrl).origin;
const syntheticText = 'Synthetic transcript: the violet teapot quotes a new price.';

const open = document.createElement('button');
open.id = 'transcript-spike-open';
open.textContent = 'Open transcript spike';
Object.assign(open.style, { position: 'fixed', left: '16px', top: '16px', zIndex: '2147483647' });
document.body.append(open);

open.addEventListener('click', async () => {
  try {
    const pip = await documentPictureInPicture.requestWindow({
      width: 400,
      height: 460,
      disallowReturnToOpener: true,
      preferInitialWindowPlacement: open.dataset.initialPlacement === 'true',
    });
    const doc = pip.document;
    doc.title = 'Transcript spike PiP';
    const button = doc.createElement('button');
    button.id = 'transcript-spike-resize';
    button.textContent = 'Expand transcript';
    const frame = doc.createElement('iframe');
    frame.id = 'transcript-spike-frame';
    frame.title = 'Transcript spike';
    frame.style.display = 'block';
    frame.style.width = '95%';
    frame.src = open.dataset.acceptOpener === 'true' ? frameUrl + '#accept-opener' : frameUrl;

    let compact;
    button.addEventListener('click', (event) => {
      button.dataset.trusted = String(event.isTrusted);
      button.dataset.active = String(pip.navigator.userActivation.isActive);
      try {
        if (compact) {
          pip.resizeTo(compact.width, compact.height);
          compact = null;
          button.textContent = 'Expand transcript';
        } else {
          compact = { width: pip.outerWidth, height: pip.outerHeight };
          pip.resizeTo(compact.width + 320, compact.height);
          button.textContent = 'Collapse transcript';
        }
      } catch (error) {
        button.dataset.error = String(error);
      }
    });

    pip.addEventListener('message', (event) => {
      if (event.source !== frame.contentWindow || event.origin !== frameOrigin) return;
      if (event.data?.type !== 'transcript/ready') return;
      frame.contentWindow.postMessage({ type: 'transcript/reset', text: syntheticText }, frameOrigin);
    });
    doc.body.append(button, frame);
  } catch (error) {
    open.dataset.error = String(error);
  }
});
