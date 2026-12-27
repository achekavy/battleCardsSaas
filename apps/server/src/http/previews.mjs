import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { PreviewContractError, validatePreviewChoice, validatePreviewCreated, validatePreviewRequest } from "../contracts/preview.mjs";
import { PreviewNotFound, withPreviewAccess } from "../preview/access.mjs";
import { ChoiceError, submitChoice } from "../preview/choice.mjs";
import { createPreviewRequest } from "../preview/create.mjs";
import { PreviewInputError, previewTarget } from "../preview/identify.mjs";
import { readPreviewStatus } from "../preview/status.mjs";
import { enqueuePreviewActions } from "../preview/advance.mjs";
import { VisitorAddressError } from "./visitor.mjs";

const maxBodyBytes = 16_384;
const route = /^\/api\/previews(?:\/([^/?#]+)(?:\/(status|choice))?)?$/;
class BadRequest extends Error {}

async function body(request) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")
      || Number(request.headers["content-length"]) > maxBodyBytes) throw new BadRequest();
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new BadRequest();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new BadRequest();
  }
}

function send(response, status, value, extra) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    ...(value !== undefined && { "Content-Type": "application/json; charset=utf-8" }),
    ...extra,
  });
  response.end(value === undefined ? undefined : JSON.stringify(value));
}

export function createPreviewServer(deps, { origin, visitorAddress, verifyAntiBot, admission, log = () => {} }) {
  if (!origin || typeof visitorAddress !== "function" || typeof verifyAntiBot !== "function" || !admission) {
    throw new TypeError("Preview HTTP configuration is required");
  }

  async function handle(request, response, receivedAt) {
    const path = route.exec(request.url);
    if (!path) return send(response, 404, { error: "not_found" });
    const [, previewId, action] = path;
    const method = !previewId || action === "choice" ? "POST" : "GET";
    if (request.method !== method) return send(response, 405, { error: "method_not_allowed" }, { Allow: method });
    if (request.headers.origin !== undefined && request.headers.origin !== origin) {
      return send(response, 403, { error: "forbidden" });
    }
    if (!previewId) {
      const input = validatePreviewRequest(await body(request));
      const domain = previewTarget(input.domain);
      const address = visitorAddress({ socketAddress: request.socket.remoteAddress, headers: request.headers });
      const confirmation = await verifyAntiBot(input.antiBotToken);
      if (!confirmation.ok) return confirmation.reason === "invalid"
        ? send(response, 403, { error: "bot_check_failed" })
        : send(response, 503, { error: "unavailable" });
      const { status, ...created } = await createPreviewRequest(deps, { domain, receivedAt, address, confirmation }, { admission });
      if (status === "rate_limited") return send(response, 429, { error: "rate_limited" });
      if (status === "replayed") return send(response, 403, { error: "bot_check_failed" });
      return send(response, 202, validatePreviewCreated(created));
    }

    const access = { previewId, accessToken: /^Bearer ([A-Za-z0-9_-]+)$/i.exec(request.headers.authorization ?? "")?.[1] };
    if (action === "choice") {
      // Authenticate before reading the body, then recheck under the root/link locks for the write.
      await withPreviewAccess(deps.ws, access, {}, () => {});
      const input = validatePreviewChoice(await body(request));
      const { workspaceId, decision } = await withPreviewAccess(deps.ws, access, { lock: true },
        async (client, context, now) => ({ ...context, decision: await submitChoice(client, input, { now }) }));
      // A retried choice can find a later step. Its scheduling still belongs
      // to the worker, including the deferred start at 02:00 UTC.
      if (decision.actions.includes("identify")) {
        await enqueuePreviewActions(deps.ops, workspaceId, { ...decision, actions: ["identify"] }, {}, new Date());
      }
      return send(response, 202);
    }
    const open = action !== "status";
    // Retry an opening whose serialization raced with another root update.
    for (let attempt = 0; ; attempt += 1) {
      try {
        let idle = false;
        const result = await readPreviewStatus(deps.ws, access, { open, onIdle: () => { idle = true; } });
        return send(response, 200, result, idle ? { "Retry-After": "60" } : {});
      } catch (error) {
        if (!open || error.code !== "40001" || attempt >= 2) throw error;
        await delay(10);
      }
    }
  }

  return createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, (request, response) => {
    const receivedAt = new Date();
    handle(request, response, receivedAt).catch((error) => {
      if (response.destroyed || response.headersSent) return;
      if (error instanceof PreviewNotFound) return send(response, 404, { error: "not_found" });
      if (error instanceof VisitorAddressError) return send(response, 403, { error: "forbidden" });
      if (error instanceof ChoiceError && error.code === "conflict") return send(response, 409, { error: "choice_conflict" });
      if (error instanceof BadRequest || error instanceof PreviewContractError
          || error instanceof PreviewInputError || error instanceof ChoiceError) {
        return send(response, 400, { error: "invalid_request" }, { Connection: "close" });
      }
      log("preview_http_unavailable");
      send(response, 503, { error: "unavailable" });
    });
  });
}
