import { normalizePublicUrl, PublicUrlError } from "../intake/public-url.mjs";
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

/**
 * Accepts one of the offered products or an exact public page of the same site or of an offered
 * product's site. Another domain is never researched through a choice. The first of two different
 * answers wins, the second gets a conflict; repeating the accepted answer does nothing.
 * Returns { accepted: true, step, repeated } — the caller enqueues the `identify` action of `step`.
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
    if (run.selectedUrl === chosen) return { accepted: true, step: run.step, repeated: true };
    throw new ChoiceError("conflict");
  }
  const offered = run.choices.map((choice) => normalizePublicUrl(choice.url));
  const sites = new Set([hostOf(run.domain), ...offered.map(hostOf)]);
  if (!offered.includes(chosen) && !sites.has(hostOf(chosen))) throw new ChoiceError("choice_not_allowed");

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
  return { accepted: true, step: next.step, repeated: false };
}
