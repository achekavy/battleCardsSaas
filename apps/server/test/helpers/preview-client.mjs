import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { validatePreviewStatus } from "../../src/contracts/preview.mjs";
import { createPreviewServer } from "../../src/http/previews.mjs";
import { admissionConfig } from "../../src/ops/preview-admission.mjs";
import { decodeAccessToken, workspaceIdForSecret } from "../../src/preview/access.mjs";
import { address, addressKey } from "./preview-isolation.mjs";

export const readyProducts = (status) => status.competitors.filter(({ kind, state, hypothesis, cards }) =>
  kind === "product" && state === "ready" && !hypothesis && cards.length > 0);

export async function previewClient(t, deps, {
  departure = () => {}, arrival = () => {}, dailyAddressLimit = 40, now = () => new Date(),
} = {}) {
  const origin = "http://localhost";
  const server = createPreviewServer(deps, {
    origin,
    visitorAddress: () => address,
    admission: admissionConfig({ addressKeys: [addressKey], dailyAddressLimit }),
    log: (event) => assert.fail(event),
    async verifyAntiBot(token) {
      if (token === "rejected") return { ok: false, reason: "invalid" };
      return { ok: true, fingerprint: createHash("sha256").update(token).digest("hex"),
        expiresAt: new Date(performance.timeOrigin + performance.now() + 60_000).toISOString() };
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  async function request(path, { accessToken, body } = {}) {
    await departure();
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/previews${path}`, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Origin: origin, ...(accessToken && { Authorization: `Bearer ${accessToken}` }),
        ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    await arrival();
    return { status: response.status, retryAfter: response.headers.get("Retry-After"),
      body: text ? JSON.parse(text) : null };
  }
  const submit = (domain, antiBotToken = randomUUID()) => request("", { body: { domain, antiBotToken } });
  async function create(domain, antiBotToken) {
    const sentAt = +now();
    const { status, body } = await submit(domain, antiBotToken);
    assert.equal(status, 202, domain);
    return { ...body, sentAt, id: workspaceIdForSecret(decodeAccessToken(body.accessToken)) };
  }
  async function read(preview, route) {
    const response = await request(`/${preview.previewId}${route}`, preview);
    assert.equal(response.status, 200);
    return { ...response, body: validatePreviewStatus(response.body), elapsedMs: +now() - preview.sentAt };
  }
  return {
    request, submit, create,
    open: (preview) => read(preview, ""),
    poll: (preview) => read(preview, "/status"),
    choose: (preview, url) => request(`/${preview.previewId}/choice`, { ...preview, body: { url } }),
  };
}
