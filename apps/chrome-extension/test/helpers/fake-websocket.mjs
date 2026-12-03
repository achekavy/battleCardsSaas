// WebSocket stand-in for unit tests in Node. The test plays the server:
// open(), message(data), serverClose(code), fail().
// createFakeWebSocket() returns a fresh class with its own `instances`, so tests do not share sockets.

export function createFakeWebSocket() {
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static instances = [];

    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.sent = [];
      this.readyState = FakeWebSocket.CONNECTING;
      this.binaryType = 'blob';
      this.closedByClient = null; // {code} once the client called close()
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      FakeWebSocket.instances.push(this);
    }

    // Like the browser: throws while connecting, drops data silently once closing or closed.
    send(data) {
      if (this.readyState === FakeWebSocket.CONNECTING) throw new Error('InvalidStateError: still connecting');
      if (this.readyState !== FakeWebSocket.OPEN) return;
      this.sent.push(data);
    }

    // The close event comes later, as in the browser.
    close(code = 1005) {
      if (this.readyState >= FakeWebSocket.CLOSING) return;
      this.closedByClient = { code };
      this.readyState = FakeWebSocket.CLOSING;
      queueMicrotask(() => {
        this.readyState = FakeWebSocket.CLOSED;
        this.onclose?.({ code, reason: '', wasClean: true });
      });
    }

    // --- server side, called by the test ---

    open() {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.({});
    }

    message(data) {
      this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) });
    }

    serverClose(code = 1000, reason = '') {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({ code, reason, wasClean: true });
    }

    // Network failure: error event, then close 1006.
    fail() {
      this.readyState = FakeWebSocket.CLOSED;
      this.onerror?.({});
      this.onclose?.({ code: 1006, reason: '', wasClean: false });
    }

    // Binary frames sent by the client (audio).
    get audioFrames() {
      return this.sent.filter((d) => typeof d !== 'string');
    }

    // Text frames sent by the client.
    get textFrames() {
      return this.sent.filter((d) => typeof d === 'string');
    }
  }
  return FakeWebSocket;
}
