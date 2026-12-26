import { readFileSync } from "node:fs";
import { withTransaction } from "../../src/db/pool.mjs";
import { prepareEvidence, recordEvidence } from "../../src/intake/evidence.mjs";
import { checkObservations } from "../../src/intake/observations.mjs";
import { checkMissingQuotes } from "../../src/intake/conflicts.mjs";
import { applyObservations } from "../../src/intake/versions.mjs";

export const fixturePages = JSON.parse(readFileSync(new URL("../fixtures/pages.json", import.meta.url), "utf8"));
export const expected = JSON.parse(readFileSync(new URL("../fixtures/expected.json", import.meta.url), "utf8"));

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
let sequence = 0;

// pages: [{ key?, url, readAt, text, outcome? }]; quotes: [{ key, page, quote, authorType?, materialType? }]
export function buildBatch({ productId, pages, quotes = [], claims = [], collector = "checklist@1", scope = ["1", "2", "3", "4", "5", "6", "7", "8"] }) {
  sequence += 1;
  const attempts = pages.map((page, index) => {
    const start = new Date(Date.parse(page.readAt) - 60_000).toISOString();
    const end = new Date(Date.parse(page.readAt) + 60_000).toISOString();
    return { key: `read-${index}`, url: page.url, scope, outcome: page.outcome ?? "read", startedAt: start, finishedAt: end };
  });
  const evidence = quotes.map(({ key, page, quote, authorType = "vendor", materialType = "pricing" }) => ({
    key, url: pages[page].url, quote, authorType, materialType, attemptKey: attempts[page].key,
  }));
  const batch = {
    batchId: `batch-${sequence}`, taskId: `task-${sequence}`, runId: `run-${sequence}`, collector, productId,
    pages: pages.filter(({ outcome = "read" }) => ["read", "partial"].includes(outcome))
      .map(({ url, readAt, text }) => ({ url, readAt, text })),
    attempts, evidence, claims, events: [], gaps: [], mentions: [],
  };
  const run = { id: batch.runId, batch_id: batch.batchId, collector, task: { taskId: batch.taskId, productId, mode: "research", sections: [1, 2, 3, 4, 5, 6, 7, 8, 9] } };
  return { batch, run };
}

// Fixture page keys and evidence keys from task 1 -> pages and quotes for buildBatch.
export function fixtureBatch({ productId, pageKeys, evidenceKeys = [], claims = [], collector }) {
  const pages = pageKeys.map((key) => ({ key, ...fixturePages[key] }));
  const quotes = evidenceKeys.map((key) => {
    const { page, quote } = expected.evidence[key];
    return { key, page: pageKeys.indexOf(page), quote };
  });
  return buildBatch({ productId, pages, quotes, claims, collector });
}

// Verify, record and apply one batch as intake would, minus receipts (task 17).
export async function deliver(writer, { batch, run }, { vendorHosts = ["northstar.example.com"], recordedAt, decideNewValue } = {}) {
  const prepared = await prepareEvidence(batch, run, { lookup: publicLookup, vendorHosts });
  const receivedAt = recordedAt ?? new Date(Math.max(0, ...batch.attempts.map(({ finishedAt }) => Date.parse(finishedAt))) + 60_000);
  return withTransaction(writer, async (tx) => {
    const recorded = await recordEvidence(tx, prepared);
    const checked = await checkObservations(tx, batch.productId, batch.claims, recorded);
    const applied = await applyObservations(tx, checked.accepted, { recordedAt: receivedAt, decideNewValue });
    const questions = await checkMissingQuotes(tx, recorded, { productId: batch.productId, recordedAt: receivedAt });
    return { recorded, checked, applied, questions, rejected: [...recorded.rejected, ...checked.rejected] };
  });
}
