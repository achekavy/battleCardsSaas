window.addEventListener('message', (event) => {
  if (event.origin !== 'https://meet.google.com' || event.data?.type !== 'transcript/reset') return;
  document.body.dataset.event = JSON.stringify({
    parent: event.source === parent,
    opener: event.source === parent.opener,
    origin: event.origin,
  });
  const sender = location.hash === '#accept-opener' ? parent.opener : parent;
  if (event.source !== sender) return;
  document.querySelector('#transcript').textContent = event.data.text;
});
parent.postMessage({ type: 'transcript/ready' }, 'https://meet.google.com');
