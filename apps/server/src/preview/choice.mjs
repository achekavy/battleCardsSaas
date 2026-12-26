import { normalizePublicUrl, PublicUrlError } from "../intake/public-url.mjs";
import { lookupUrl } from "../registry/lookup.mjs";
import { PreviewNotFound } from "./access.mjs";
import { closeWait } from "./identify.mjs";
import { readPreviewRun, updatePreviewRun } from "./store.mjs";

// The visitor's answer to needs_choice («Адрес и выбор продукта»). Runs on a client already inside
// the preview's access context (withPreviewAccess); the root is locked and must still be alive.

export class ChoiceError extends Error {
  constructor(code) {
    super(code);
    this.name = "ChoiceError";
    this.code = code; // "conflict" (HTTP 409) or "choice_not_allowed" / "invalid_url" (HTTP 400)
  }
}

function hostOf(url) {
  return new URL(url).hostname;
}

// Canonical registry products behind an address (ws_worker reads the public registry, no DNS).
async function registryProducts(client, url) {
  const found = await lookupUrl(client, url);
  if (found.state === "found") return [found.productId];
  if (found.state === "candidates") return found.candidates.map(({ productId }) => productId);
  return [];
}

// A page of another host is allowed only when the registry binds that host to an offered product
// (a confirmed alias). A namesake on another domain is a different product and is refused.
async function isOfferedAlias(client, run, chosen) {
  const offered = new Set();
  for (const url of [run.selectedUrl ?? run.domain, ...run.choices.map((choice) => choice.url)]) {
    for (const id of await registryProducts(client, url)) offered.add(id);
  }
  return (await registryProducts(client, chosen)).some((id) => offered.has(id));
}

/**
 * Accepts one of the offered products, an exact public page of the same site or of an offered product's
 * site, or a page of an offered product's confirmed alias. Another domain is never researched through a
 * choice. The first of two different answers wins, the second gets a conflict.
 * Returns { accepted: true, repeated, step, actions }: after commit the caller enqueues `actions` at `step`
 * (keys make it idempotent). A repeat of the accepted answer changes nothing and hands back the current
 * step's own actions, so a lost enqueue is recovered and no work starts twice.
 */
export async function submitChoice(client, { url }, { now = new Date() } = {}) {
  const { rows: [root] } = await client.query(
    "SELECT expires_at, clock_timestamp() AS current FROM ws.workspace WHERE id = ws.current_workspace_id() FOR UPDATE",
  );
  if (!root || root.expires_at <= root.current) throw new PreviewNotFound();
  let chosen;
  try {
    chosen = normalizePublicUrl(url);
  } catch (error) {
    if (error instanceof PublicUrlError) throw new ChoiceError("invalid_url");
    throw error;
  }

  const run = await readPreviewRun(client, { lock: true });
  if (run.state !== "needs_choice") {
    if (run.selectedUrl === chosen) return { accepted: true, repeated: true, step: run.step, actions: run.actions };
    throw new ChoiceError("conflict");
  }
  const offered = run.choices.map((choice) => normalizePublicUrl(choice.url));
  const sites = new Set([hostOf(run.domain), ...offered.map(hostOf)]);
  if (!offered.includes(chosen) && !sites.has(hostOf(chosen)) && !(await isOfferedAlias(client, run, chosen))) {
    throw new ChoiceError("choice_not_allowed");
  }

  const next = await updatePreviewRun(client, run.step, {
    state: "identifying",
    stage: "resolve_choice",
    selectedUrl: chosen,
    choices: [],
    awaitingJobIds: [],
    timings: closeWait(run.timings, "choice", new Date(now).toISOString()),
    actions: ["identify"],
  });
  if (!next) throw new ChoiceError("conflict");
  return { accepted: true, repeated: false, step: next.step, actions: next.actions };
}
